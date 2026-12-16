use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tokio::sync::oneshot;
use tokio::time::Instant;

pub(crate) trait Key: Copy + Eq + Hash + Send + 'static {}

impl<T: Copy + Eq + Hash + Send + 'static> Key for T {}

struct Rotation<K, W> {
    keys: VecDeque<K>,
    waiting: HashMap<K, VecDeque<W>>,
}

impl<K, W> Default for Rotation<K, W> {
    fn default() -> Self {
        Self {
            keys: VecDeque::new(),
            waiting: HashMap::new(),
        }
    }
}

impl<K: Key, W> Rotation<K, W> {
    fn push(&mut self, key: K, waiter: W) {
        let queue = self.waiting.entry(key).or_default();
        if queue.is_empty() {
            self.keys.push_back(key);
        }
        queue.push_back(waiter);
    }

    fn next(&mut self, finished: K) -> Option<(K, W)> {
        if self.keys.len() > 1 && self.keys.front() == Some(&finished) {
            self.keys.rotate_left(1);
        }
        let key = self.keys.pop_front()?;
        let Entry::Occupied(mut queue) = self.waiting.entry(key) else {
            unreachable!("a key in rotation has waiters");
        };
        let waiter = queue
            .get_mut()
            .pop_front()
            .expect("a key in rotation has waiters");
        if queue.get().is_empty() {
            queue.remove();
        } else {
            self.keys.push_back(key);
        }
        Some((key, waiter))
    }

    fn remove(&mut self, key: K, leaving: impl Fn(&W) -> bool) {
        let Entry::Occupied(mut queue) = self.waiting.entry(key) else {
            return;
        };
        queue.get_mut().retain(|waiter| !leaving(waiter));
        if queue.get().is_empty() {
            queue.remove();
            self.keys.retain(|waiting| *waiting != key);
        }
    }
}

struct Waiter<P: Key, K: Key> {
    id: u64,
    pass: oneshot::Sender<Pass<P, K>>,
}

struct Place<P: Key, K: Key> {
    holders: usize,
    rotation: Rotation<K, Waiter<P, K>>,
}

struct Places<P: Key, K: Key> {
    capacity: usize,
    held: HashMap<P, Place<P, K>>,
    next_id: u64,
}

type Shared<P, K> = Arc<Mutex<Places<P, K>>>;

fn lock<P: Key, K: Key>(places: &Shared<P, K>) -> MutexGuard<'_, Places<P, K>> {
    places.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) struct Turns<P: Key, K: Key> {
    places: Shared<P, K>,
}

impl<P: Key, K: Key> Clone for Turns<P, K> {
    fn clone(&self) -> Self {
        Self {
            places: Arc::clone(&self.places),
        }
    }
}

impl<P: Key, K: Key> Turns<P, K> {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            places: Arc::new(Mutex::new(Places {
                capacity: capacity.max(1),
                held: HashMap::new(),
                next_id: 0,
            })),
        }
    }

    pub(crate) async fn wait(&self, place: P, key: K, deadline: Instant) -> Option<Pass<P, K>> {
        let (receiver, _queued) = {
            let mut guard = lock(&self.places);
            let Places {
                capacity,
                held,
                next_id,
            } = &mut *guard;
            let entry = held.entry(place).or_insert_with(|| Place {
                holders: 0,
                rotation: Rotation::default(),
            });
            if entry.holders < *capacity {
                entry.holders += 1;
                return Some(Pass {
                    places: Some(Arc::clone(&self.places)),
                    place,
                    key,
                });
            }
            let id = *next_id;
            *next_id += 1;
            let (pass, receiver) = oneshot::channel();
            entry.rotation.push(key, Waiter { id, pass });
            let queued = Queued {
                places: Arc::clone(&self.places),
                place,
                key,
                id,
            };
            (receiver, queued)
        };
        tokio::time::timeout_at(deadline, receiver).await.ok()?.ok()
    }
}

pub(crate) struct Pass<P: Key, K: Key> {
    places: Option<Shared<P, K>>,
    place: P,
    key: K,
}

impl<P: Key, K: Key> Pass<P, K> {
    pub(crate) fn key(&self) -> K {
        self.key
    }
}

impl<P: Key, K: Key> Drop for Pass<P, K> {
    fn drop(&mut self) {
        let Some(places) = self.places.take() else {
            return;
        };
        let mut guard = lock(&places);
        let Entry::Occupied(mut place) = guard.held.entry(self.place) else {
            return;
        };
        while let Some((key, waiter)) = place.get_mut().rotation.next(self.key) {
            let pass = Pass {
                places: Some(Arc::clone(&places)),
                place: self.place,
                key,
            };
            match waiter.pass.send(pass) {
                Ok(()) => return,
                Err(mut abandoned) => abandoned.places = None,
            }
        }
        place.get_mut().holders -= 1;
        if place.get().holders == 0 {
            place.remove();
        }
    }
}

struct Queued<P: Key, K: Key> {
    places: Shared<P, K>,
    place: P,
    key: K,
    id: u64,
}

impl<P: Key, K: Key> Drop for Queued<P, K> {
    fn drop(&mut self) {
        if let Some(place) = lock(&self.places).held.get_mut(&self.place) {
            place
                .rotation
                .remove(self.key, |waiter| waiter.id == self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn drain(rotation: &mut Rotation<u8, &'static str>, mut finished: u8) -> Vec<&'static str> {
        let mut order = Vec::new();
        while let Some((key, waiter)) = rotation.next(finished) {
            order.push(waiter);
            finished = key;
        }
        order
    }

    #[test]
    fn turns_alternate_between_keys_in_arrival_order_within_each() {
        let mut rotation = Rotation::default();
        for (key, waiter) in [
            (1, "a1"),
            (1, "a2"),
            (2, "b1"),
            (1, "a3"),
            (3, "c1"),
            (2, "b2"),
        ] {
            rotation.push(key, waiter);
        }
        assert_eq!(
            drain(&mut rotation, 9),
            ["a1", "b1", "c1", "a2", "b2", "a3"]
        );
        assert!(rotation.keys.is_empty() && rotation.waiting.is_empty());
    }

    #[test]
    fn the_key_that_just_ran_goes_after_another_waiting_key() {
        let mut rotation = Rotation::default();
        rotation.push(1, "a2");
        rotation.push(2, "b1");
        assert_eq!(drain(&mut rotation, 1), ["b1", "a2"]);
    }

    #[test]
    fn a_lone_key_keeps_its_turns() {
        let mut rotation = Rotation::default();
        rotation.push(1, "a2");
        rotation.push(1, "a3");
        assert_eq!(drain(&mut rotation, 1), ["a2", "a3"]);
    }

    #[test]
    fn a_waiter_that_leaves_loses_only_its_own_place() {
        let mut rotation = Rotation::default();
        for (key, waiter) in [(1, "a1"), (2, "b1"), (1, "a2"), (3, "c1")] {
            rotation.push(key, waiter);
        }
        rotation.remove(2, |waiter| *waiter == "b1");
        rotation.remove(1, |waiter| *waiter == "a1");
        assert_eq!(rotation.keys, [1, 3]);
        assert_eq!(drain(&mut rotation, 9), ["a2", "c1"]);
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(5)
    }

    fn places(turns: &Turns<(), u8>) -> usize {
        lock(&turns.places).held.len()
    }

    #[tokio::test]
    async fn passes_up_to_capacity_without_waiting() {
        let turns = Turns::new(2);
        let first = turns.wait((), 1, soon()).await;
        let second = turns.wait((), 1, soon()).await;
        assert!(first.is_some() && second.is_some());
        let third = turns.wait((), 2, Instant::now()).await;
        assert!(third.is_none());
        drop((first, second));
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_freed_pass_goes_to_another_key_before_the_flood() {
        let turns = Turns::new(2);
        let held = [
            turns.wait((), 1, soon()).await.unwrap(),
            turns.wait((), 1, soon()).await.unwrap(),
        ];
        let flood: Vec<_> = (0..5)
            .map(|_| {
                let turns = turns.clone();
                tokio::spawn(async move { turns.wait((), 1, soon()).await.map(|pass| pass.key()) })
            })
            .collect();
        while lock(&turns.places).held[&()]
            .rotation
            .waiting
            .get(&1)
            .map_or(0, VecDeque::len)
            < 5
        {
            tokio::task::yield_now().await;
        }
        let other = {
            let turns = turns.clone();
            tokio::spawn(async move { turns.wait((), 2, soon()).await })
        };
        while lock(&turns.places).held[&()].rotation.keys.len() < 2 {
            tokio::task::yield_now().await;
        }
        let [first, second] = held;
        drop(first);
        let other = other
            .await
            .unwrap()
            .expect("the other key gets the freed pass");
        assert_eq!(other.key(), 2);
        assert!(flood.iter().all(|waiter| !waiter.is_finished()));
        drop((second, other));
        for waiter in flood {
            assert_eq!(waiter.await.unwrap(), Some(1));
        }
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_waiter_past_its_deadline_leaves_the_queue() {
        let turns = Turns::new(1);
        let held = turns.wait((), 1, soon()).await.unwrap();
        let deadline = Instant::now() + Duration::from_millis(10);
        assert!(turns.wait((), 2, deadline).await.is_none());
        assert!(lock(&turns.places).held[&()].rotation.waiting.is_empty());
        drop(held);
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_cancelled_waiter_neither_keeps_its_place_nor_strands_a_pass() {
        let turns = Turns::new(1);
        let held = turns.wait((), 1, soon()).await.unwrap();
        let cancelled = {
            let turns = turns.clone();
            tokio::spawn(async move { turns.wait((), 2, soon()).await.is_some() })
        };
        while lock(&turns.places).held[&()].rotation.keys.is_empty() {
            tokio::task::yield_now().await;
        }
        cancelled.abort();
        assert!(cancelled.await.unwrap_err().is_cancelled());
        assert!(lock(&turns.places).held[&()].rotation.waiting.is_empty());
        drop(held);
        assert!(turns.wait((), 3, Instant::now()).await.is_some());
    }

    #[tokio::test]
    async fn a_pass_sent_to_a_waiter_that_left_moves_on() {
        let turns = Turns::new(1);
        let held = turns.wait((), 1, soon()).await.unwrap();
        let (gone, receiver) = oneshot::channel();
        drop(receiver);
        lock(&turns.places)
            .held
            .get_mut(&())
            .unwrap()
            .rotation
            .push(2, Waiter { id: 99, pass: gone });
        let next = {
            let turns = turns.clone();
            tokio::spawn(async move { turns.wait((), 3, soon()).await.map(|pass| pass.key()) })
        };
        while lock(&turns.places).held[&()].rotation.keys.len() < 2 {
            tokio::task::yield_now().await;
        }
        drop(held);
        assert_eq!(next.await.unwrap(), Some(3));
        assert_eq!(places(&turns), 0);
    }
}

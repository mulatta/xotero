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

    fn step_back(&mut self, finished: K) {
        if self.keys.len() > 1 && self.keys.front() == Some(&finished) {
            self.keys.rotate_left(1);
        }
    }

    fn pop_if(&mut self, fits: impl Fn(&W) -> bool) -> Option<(K, W)> {
        let key = *self.keys.front()?;
        let Entry::Occupied(mut queue) = self.waiting.entry(key) else {
            unreachable!("a key in rotation has waiters");
        };
        if !queue.get().front().is_some_and(fits) {
            return None;
        }
        let waiter = queue
            .get_mut()
            .pop_front()
            .expect("a key in rotation has waiters");
        self.keys.pop_front();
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
    weight: usize,
    pass: oneshot::Sender<Pass<P, K>>,
}

struct Place<P: Key, K: Key> {
    used: usize,
    rotation: Rotation<K, Waiter<P, K>>,
}

struct Places<P: Key, K: Key> {
    capacity: usize,
    held: HashMap<P, Place<P, K>>,
    next_id: u64,
}

impl<P: Key, K: Key> Places<P, K> {
    fn release(&mut self, shared: &Shared<P, K>, pass: &Pass<P, K>) {
        let Some(place) = self.held.get_mut(&pass.place) else {
            return;
        };
        place.used -= pass.weight;
        place.rotation.step_back(pass.key);
        self.let_in(shared, pass.place);
    }

    fn leave(&mut self, shared: &Shared<P, K>, queued: &Queued<P, K>) {
        let Some(place) = self.held.get_mut(&queued.place) else {
            return;
        };
        place
            .rotation
            .remove(queued.key, |waiter| waiter.id == queued.id);
        self.let_in(shared, queued.place);
    }

    fn let_in(&mut self, shared: &Shared<P, K>, at: P) {
        let Entry::Occupied(mut held) = self.held.entry(at) else {
            return;
        };
        let place = held.get_mut();
        while let Some((key, Waiter { weight, pass, .. })) = place
            .rotation
            .pop_if(|waiter| waiter.weight <= self.capacity - place.used)
        {
            match pass.send(Pass {
                places: Some(Arc::clone(shared)),
                place: at,
                key,
                weight,
            }) {
                Ok(()) => place.used += weight,
                Err(mut abandoned) => abandoned.places = None,
            }
        }
        if place.used == 0 && place.rotation.keys.is_empty() {
            held.remove();
        }
    }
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

    pub(crate) fn waited_for(&self, place: P) -> bool {
        lock(&self.places)
            .held
            .get(&place)
            .is_some_and(|place| !place.rotation.keys.is_empty())
    }

    pub(crate) async fn wait(&self, place: P, key: K, deadline: Instant) -> Option<Pass<P, K>> {
        self.wait_for_weight(place, key, 1, deadline).await
    }

    pub(crate) async fn wait_for_weight(
        &self,
        place: P,
        key: K,
        weight: usize,
        deadline: Instant,
    ) -> Option<Pass<P, K>> {
        let (receiver, _queued) = {
            let mut guard = lock(&self.places);
            let Places {
                capacity,
                held,
                next_id,
            } = &mut *guard;
            let entry = held.entry(place).or_insert_with(|| Place {
                used: 0,
                rotation: Rotation::default(),
            });
            if entry.rotation.keys.is_empty() && weight <= *capacity - entry.used {
                entry.used += weight;
                return Some(Pass {
                    places: Some(Arc::clone(&self.places)),
                    place,
                    key,
                    weight,
                });
            }
            let id = *next_id;
            *next_id += 1;
            let (pass, receiver) = oneshot::channel();
            entry.rotation.push(key, Waiter { id, weight, pass });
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
    weight: usize,
}

impl<P: Key, K: Key> Pass<P, K> {
    pub(crate) fn key(&self) -> K {
        self.key
    }
}

impl<P: Key, K: Key> Drop for Pass<P, K> {
    fn drop(&mut self) {
        if let Some(places) = self.places.take() {
            lock(&places).release(&places, self);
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
        lock(&self.places).leave(&self.places, self);
    }
}

#[cfg(test)]
mod tests {
    use std::task::Poll;
    use std::time::Duration;

    use futures_util::poll;

    use super::*;

    fn drain(rotation: &mut Rotation<u8, &'static str>, mut finished: u8) -> Vec<&'static str> {
        let mut order = Vec::new();
        loop {
            rotation.step_back(finished);
            let Some((key, waiter)) = rotation.pop_if(|_| true) else {
                return order;
            };
            order.push(waiter);
            finished = key;
        }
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
            .push(
                2,
                Waiter {
                    id: 99,
                    weight: 1,
                    pass: gone,
                },
            );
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

    type Waiting = std::pin::Pin<Box<dyn std::future::Future<Output = Option<Pass<(), u8>>>>>;

    fn weighing(turns: &Turns<(), u8>, key: u8, weight: usize, deadline: Instant) -> Waiting {
        let turns = turns.clone();
        Box::pin(async move { turns.wait_for_weight((), key, weight, deadline).await })
    }

    async fn waits(waiting: &mut Waiting) -> bool {
        poll!(waiting).is_pending()
    }

    async fn entered(waiting: &mut Waiting) -> Pass<(), u8> {
        match poll!(waiting) {
            Poll::Ready(pass) => pass.expect("a pass before the deadline"),
            Poll::Pending => panic!("still waiting"),
        }
    }

    #[tokio::test]
    async fn one_release_lets_in_every_waiter_that_fits() {
        let turns = Turns::new(10);
        let held = entered(&mut weighing(&turns, 1, 10, soon())).await;
        let mut first = weighing(&turns, 2, 4, soon());
        let mut second = weighing(&turns, 3, 6, soon());
        let mut third = weighing(&turns, 4, 1, soon());
        assert!(waits(&mut first).await);
        assert!(waits(&mut second).await);
        assert!(waits(&mut third).await);
        drop(held);
        let first = entered(&mut first).await;
        let second = entered(&mut second).await;
        assert!(waits(&mut third).await);
        drop(first);
        drop((second, entered(&mut third).await));
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_small_newcomer_does_not_pass_a_large_waiter() {
        let turns = Turns::new(10);
        let held = entered(&mut weighing(&turns, 1, 6, soon())).await;
        let mut large = weighing(&turns, 2, 8, soon());
        let mut small = weighing(&turns, 3, 3, soon());
        assert!(waits(&mut large).await);
        assert!(waits(&mut small).await);
        drop(held);
        let large = entered(&mut large).await;
        assert!(waits(&mut small).await);
        drop(large);
        entered(&mut small).await;
    }

    #[tokio::test]
    async fn freed_weight_goes_to_another_key_before_the_flood() {
        let turns = Turns::new(10);
        let first = entered(&mut weighing(&turns, 1, 4, soon())).await;
        let second = entered(&mut weighing(&turns, 1, 4, soon())).await;
        let mut third = weighing(&turns, 1, 4, soon());
        let mut fourth = weighing(&turns, 1, 4, soon());
        assert!(waits(&mut third).await);
        assert!(waits(&mut fourth).await);
        drop(first);
        let third = entered(&mut third).await;
        let mut other = weighing(&turns, 2, 4, soon());
        assert!(waits(&mut other).await);
        drop(second);
        let other = entered(&mut other).await;
        assert!(waits(&mut fourth).await);
        drop(third);
        let fourth = entered(&mut fourth).await;
        drop((other, fourth));
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_head_past_its_deadline_lets_the_next_waiter_in() {
        let turns = Turns::new(10);
        let held = entered(&mut weighing(&turns, 1, 6, soon())).await;
        let deadline = Instant::now() + Duration::from_millis(10);
        let mut large = weighing(&turns, 2, 8, deadline);
        let mut small = weighing(&turns, 3, 4, soon());
        assert!(waits(&mut large).await);
        assert!(waits(&mut small).await);
        assert!(large.await.is_none());
        let small = entered(&mut small).await;
        drop((held, small));
        assert_eq!(places(&turns), 0);
    }

    #[tokio::test]
    async fn a_cancelled_head_lets_the_next_waiter_in() {
        let turns = Turns::new(10);
        let held = entered(&mut weighing(&turns, 1, 6, soon())).await;
        let mut large = weighing(&turns, 2, 8, soon());
        let mut small = weighing(&turns, 3, 4, soon());
        assert!(waits(&mut large).await);
        assert!(waits(&mut small).await);
        drop(large);
        let small = entered(&mut small).await;
        drop((held, small));
        assert_eq!(places(&turns), 0);
    }
}

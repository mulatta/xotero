use std::collections::{HashMap, HashSet};

use sha2::{Digest as _, Sha256};

use super::model::{
    stamp, Body, Creation, Decision, Field, FileRef, Final, Home, Kind, Millis, Needs, Number,
    Rename, Rule, Sent, Stored, Target, Unfit, Write, AHEAD, KEPT, PARENT, PURGED, TRASHED, URL,
    VALID,
};
use crate::domain::{CommandId, Digest, RecordId, UploadId, UserId};
use crate::limits::MAX_CELLS_READ;

pub struct Cell {
    pub home: Home,
    pub version: CommandId,
    pub number: Number,
    pub value: Option<Stored>,
}

#[derive(Clone, Copy)]
pub struct Remembered {
    pub account: UserId,
    pub fingerprint: [u8; 16],
    pub decided: Millis,
    pub result: Final,
}

pub struct Moment {
    pub now: Millis,
    pub account: UserId,
    pub may_write: bool,
    pub may_file: bool,
    pub library: RecordId,
}

pub struct WantedCell {
    pub record: RecordId,
    pub field: Field,
    pub base: Option<CommandId>,
    pub always: bool,
    pub bytes: usize,
}

#[derive(Default)]
pub struct Wanted {
    pub commands: Vec<CommandId>,
    pub cells: Vec<WantedCell>,
    pub above: Vec<RecordId>,
    pub under: Vec<RecordId>,
    pub whole: Vec<RecordId>,
    pub enters: Vec<(RecordId, RecordId)>,
    pub filed: Vec<RecordId>,
    pub digests: Vec<Digest>,
    pub counted: Vec<RecordId>,
}

impl Wanted {
    fn life(&mut self, record: RecordId) {
        self.cells.push(WantedCell {
            record,
            field: Field::listed(PURGED),
            base: None,
            always: true,
            bytes: 0,
        });
    }

    fn room(&mut self, record: RecordId) {
        self.counted.push(record);
        self.cells.push(WantedCell {
            record,
            field: Field::listed(TRASHED),
            base: None,
            always: false,
            bytes: 0,
        });
    }

    fn place(&mut self, record: RecordId) {
        self.cells.push(WantedCell {
            record,
            field: Field::listed(PARENT),
            base: None,
            always: true,
            bytes: 0,
        });
        self.under.push(record);
    }

    fn target(&mut self, target: &Target, library: RecordId, adds: bool) -> RecordId {
        match *target {
            Target::Library => library,
            Target::Record { id, .. } => {
                self.life(id);
                if adds && id != library {
                    self.room(id);
                }
                id
            }
        }
    }

    fn cell(&mut self, record: RecordId, field: &Field, value: &Stored, base: Option<CommandId>) {
        self.cells.push(WantedCell {
            record,
            field: field.clone(),
            base,
            always: field.as_str() == PARENT,
            bytes: value.as_str().len(),
        });
    }
}

fn links(field: &Field, value: &Stored) -> bool {
    field.as_str() == URL && value.as_str() != r#""""#
}

pub fn wanted(sent: &[Sent], library: RecordId) -> Wanted {
    let mut wanted = Wanted::default();
    for command in sent {
        wanted.commands.extend(CommandId::parse(&command.id));
        match &command.body {
            Err(_) => {}
            Ok(Body::Create(creation)) => {
                wanted.life(creation.record);
                if let Some(parent) = creation.parent {
                    wanted.life(parent);
                    wanted.enters.push((creation.record, parent));
                    if creation.kind == Kind::Annotation {
                        wanted.place(parent);
                    }
                }
            }
            Ok(Body::Write(write)) => {
                let record = wanted.target(&write.target, library, write.base.is_none());
                wanted.cell(record, &write.field, &write.value, write.base);
                if let Some(file) = &write.file {
                    wanted.filed.push(record);
                    wanted.digests.push(file.digest.clone());
                    wanted.place(record);
                }
                let of_attachment = matches!(
                    write.target,
                    Target::Record {
                        kinds: [Kind::Attachment],
                        ..
                    }
                );
                if of_attachment && links(&write.field, &write.value) {
                    wanted.place(record);
                }
                if write.field.as_str() == PARENT {
                    wanted.under.push(record);
                }
                match write.needs {
                    Some(Needs::Parent(parent)) => {
                        wanted.life(parent);
                        wanted.above.push(parent);
                        wanted.enters.push((record, parent));
                    }
                    Some(Needs::Collection(other) | Needs::Item(other)) => wanted.life(other),
                    None => {}
                }
            }
            Ok(Body::Rename(rename)) => {
                let adds = rename.changes.iter().any(|change| change.base.is_none());
                let record = wanted.target(&rename.target, library, adds);
                for change in &rename.changes {
                    wanted.cell(record, &change.field, &change.value, change.base);
                }
            }
            Ok(Body::Purge { record, .. }) => wanted.whole.push(*record),
        }
    }
    wanted
}

pub struct Put {
    pub record: RecordId,
    pub field: Field,
    pub home: Home,
    pub version: CommandId,
    pub number: Number,
    pub value: Stored,
}

pub struct Writes {
    pub head: Number,
    pub puts: Vec<Put>,
    pub erased: Vec<RecordId>,
    pub outcomes: Vec<(CommandId, Remembered)>,
    pub files: Vec<(RecordId, FileRef)>,
    pub unfiled: Vec<RecordId>,
    pub used: Vec<UploadId>,
    pub retired: Vec<Digest>,
}

pub struct Own {
    pub digest: Digest,
    pub size: u64,
    pub missing: bool,
}

pub struct Ready {
    pub upload: UploadId,
    pub size: u64,
}

#[derive(Default)]
pub struct Shelf {
    pub own: HashMap<RecordId, Own>,
    pub elsewhere: HashMap<Digest, u64>,
    pub ready: HashMap<Digest, Vec<Ready>>,
}

impl Shelf {
    fn stored(&self, digest: &Digest) -> Option<u64> {
        self.elsewhere.get(digest).copied().or_else(|| {
            self.own
                .values()
                .find(|own| !own.missing && own.digest == *digest)
                .map(|own| own.size)
        })
    }
}

enum Life {
    Absent,
    Purged,
    Live(Kind),
}

#[derive(Clone, Copy, PartialEq)]
enum Fit {
    Adds,
    Follows,
    Holds { number: Number, version: CommandId },
    Differs,
}

pub struct Seen {
    head: Number,
    cells: HashMap<(RecordId, Field), Cell>,
    held: HashMap<RecordId, usize>,
    outcomes: HashMap<CommandId, Remembered>,
    written: HashSet<(RecordId, Field)>,
    whole: HashSet<RecordId>,
    erased: Vec<RecordId>,
    fresh: Vec<CommandId>,
    shelf: Shelf,
    filed: HashMap<RecordId, FileRef>,
    unfiled: Vec<RecordId>,
    used: Vec<UploadId>,
    retired: Vec<Digest>,
}

impl Seen {
    pub fn at(head: Number) -> Self {
        Self {
            head,
            cells: HashMap::new(),
            held: HashMap::new(),
            outcomes: HashMap::new(),
            written: HashSet::new(),
            whole: HashSet::new(),
            erased: Vec::new(),
            fresh: Vec::new(),
            shelf: Shelf::default(),
            filed: HashMap::new(),
            unfiled: Vec::new(),
            used: Vec::new(),
            retired: Vec::new(),
        }
    }

    pub fn shelve(&mut self, shelf: Shelf) {
        self.shelf = shelf;
    }

    pub fn hold(&mut self, record: RecordId, field: Field, cell: Cell) {
        match self.cells.entry((record, field)) {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert(cell);
            }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                if slot.get().value.is_none() {
                    slot.get_mut().value = cell.value;
                }
            }
        }
    }

    pub fn count(&mut self, record: RecordId, cells: usize) {
        self.held.insert(record, cells);
    }

    pub fn read_in_full(&mut self, record: RecordId) {
        self.whole.insert(record);
    }

    pub fn remember(&mut self, id: CommandId, known: Remembered) {
        self.outcomes.insert(id, known);
    }

    pub fn into_writes(mut self) -> Writes {
        let mut puts = Vec::with_capacity(self.written.len());
        for (record, field) in self.written {
            if let Some(cell) = self.cells.remove(&(record, field.clone())) {
                if let Some(value) = cell.value {
                    puts.push(Put {
                        record,
                        field,
                        home: cell.home,
                        version: cell.version,
                        number: cell.number,
                        value,
                    });
                }
            }
        }
        let outcomes = self
            .fresh
            .iter()
            .filter_map(|id| self.outcomes.get(id).map(|known| (*id, *known)))
            .collect();
        Writes {
            head: self.head,
            puts,
            erased: self.erased,
            outcomes,
            files: self.filed.into_iter().collect(),
            unfiled: self.unfiled,
            used: self.used,
            retired: self.retired,
        }
    }

    fn life(&self, record: RecordId) -> Life {
        match self.cells.get(&(record, Field::listed(PURGED))) {
            None => Life::Absent,
            Some(Cell {
                home: Home::Record(kind),
                value: Some(value),
                ..
            }) if *value == Stored::flag(false) => Life::Live(*kind),
            Some(_) => Life::Purged,
        }
    }

    fn next(&mut self) -> Number {
        self.head = Number(self.head.0 + 1);
        self.head
    }

    fn put(&mut self, record: RecordId, field: Field, home: Home, value: Stored, by: CommandId) {
        let key = (record, field);
        let cell = Cell {
            home,
            version: by,
            number: self.head,
            value: Some(value),
        };
        if self.cells.insert(key.clone(), cell).is_none() {
            *self.held.entry(record).or_default() += 1;
        }
        self.written.insert(key);
    }

    fn home(&self, target: &Target, library: RecordId) -> Result<(RecordId, Home), Final> {
        match *target {
            Target::Library => Ok((library, Home::Library)),
            Target::Record { id, kinds } => match self.life(id) {
                Life::Absent | Life::Purged => Err(Final::Gone),
                Life::Live(kind) if !kinds.contains(&kind) => Err(Final::Invalid(Rule::Kind)),
                Life::Live(kind) => Ok((id, Home::Record(kind))),
            },
        }
    }

    fn fit(&self, record: RecordId, field: &Field, value: &Stored, base: Option<CommandId>) -> Fit {
        match self.cells.get(&(record, field.clone())) {
            None if base.is_none() => Fit::Adds,
            None => Fit::Differs,
            Some(cell) if Some(cell.version) == base => Fit::Follows,
            Some(cell) if cell.value.as_ref() == Some(value) => Fit::Holds {
                number: cell.number,
                version: cell.version,
            },
            Some(_) => Fit::Differs,
        }
    }

    fn full(&self, record: RecordId, adds: &[&Field]) -> bool {
        let trashed = Field::listed(TRASHED);
        let kept = !adds.contains(&&trashed) && !self.cells.contains_key(&(record, trashed));
        let held = self.held.get(&record).copied().unwrap_or(0);
        held + adds.len() + usize::from(kept) > MAX_CELLS_READ
    }

    fn inside(&self, mut at: RecordId, record: RecordId) -> bool {
        for _ in 0..=self.cells.len() {
            if at == record {
                return true;
            }
            let above = self
                .cells
                .get(&(at, Field::listed(PARENT)))
                .and_then(|cell| cell.value.as_ref())
                .and_then(Stored::as_parent);
            match above {
                Some(above) => at = above,
                None => return false,
            }
        }
        true
    }

    fn of_note(&self, attachment: RecordId) -> bool {
        self.cells
            .get(&(attachment, Field::listed(PARENT)))
            .and_then(|cell| cell.value.as_ref())
            .and_then(Stored::as_parent)
            .is_some_and(|parent| matches!(self.life(parent), Life::Live(Kind::Note)))
    }

    fn create(&mut self, id: CommandId, creation: &Creation) -> Final {
        match self.life(creation.record) {
            Life::Live(_) => return Final::Conflict,
            Life::Purged => return Final::Gone,
            Life::Absent => {}
        }
        if let Some(parent) = creation.parent {
            match self.life(parent) {
                Life::Absent | Life::Purged => return Final::Gone,
                Life::Live(kind) if !creation.kind.parents().contains(&kind) => {
                    return Final::Invalid(Rule::Parent)
                }
                Life::Live(Kind::Attachment) if self.of_note(parent) => {
                    return Final::Invalid(Rule::Parent)
                }
                Life::Live(Kind::Note)
                    if creation
                        .cells
                        .iter()
                        .any(|(field, value)| links(field, value)) =>
                {
                    return Final::Invalid(Rule::Parent)
                }
                Life::Live(_) => {}
            }
        }
        let number = self.next();
        let home = Home::Record(creation.kind);
        let record = creation.record;
        self.whole.insert(record);
        self.put(record, Field::listed(PURGED), home, Stored::flag(false), id);
        if !creation.kind.parents().is_empty() {
            let parent = Stored::parent(creation.parent);
            self.put(record, Field::listed(PARENT), home, parent, id);
        }
        for (field, value) in &creation.cells {
            self.put(record, field.clone(), home, value.clone(), id);
        }
        Final::Applied {
            number,
            version: id,
        }
    }

    fn write(&mut self, id: CommandId, write: &Write, library: RecordId) -> Final {
        let (record, home) = match self.home(&write.target, library) {
            Ok(found) => found,
            Err(refusal) => return refusal,
        };
        let held = self.cells.get(&(record, write.field.clone()));
        let stays = held.is_some_and(|cell| cell.value.as_ref() == Some(&write.value));
        let moves = write.field.as_str() == PARENT && !stays;
        let other_file = write.file.as_ref().is_some_and(|file| !file.is_image());
        let unfit = moves || other_file || links(&write.field, &write.value);
        if unfit && home == Home::Record(Kind::Attachment) && self.of_note(record) {
            return Final::Invalid(Rule::Parent);
        }
        let (other, wanted): (_, &[Kind]) = match write.needs {
            Some(Needs::Parent(parent)) => match home {
                Home::Record(kind) if moves => (Some(parent), kind.moves_under()),
                Home::Record(kind) => (Some(parent), kind.parents()),
                Home::Library => (Some(parent), &[]),
            },
            Some(Needs::Collection(other)) => (Some(other), &[Kind::Collection]),
            Some(Needs::Item(other)) => (Some(other), &[Kind::Item]),
            None => (None, &[]),
        };
        if let Some(other) = other {
            let parent = matches!(write.needs, Some(Needs::Parent(_)));
            match self.life(other) {
                Life::Absent | Life::Purged => return Final::Gone,
                Life::Live(kind) if !wanted.contains(&kind) => {
                    return Final::Invalid(if parent { Rule::Parent } else { Rule::Kind })
                }
                Life::Live(_) if parent && self.inside(other, record) => {
                    return Final::Invalid(Rule::Cycle)
                }
                Life::Live(_) => {}
            }
        }
        let lost =
            write.file.is_some() && self.shelf.own.get(&record).is_some_and(|own| own.missing);
        let fit = self.fit(record, &write.field, &write.value, write.base);
        match fit {
            Fit::Holds { number, version } if !lost => return Final::Applied { number, version },
            Fit::Holds { .. } | Fit::Differs => return Final::Conflict,
            Fit::Adds | Fit::Follows => {}
        }
        let bound = matches!(home, Home::Record(_));
        if bound && fit == Fit::Adds && self.full(record, &[&write.field]) {
            return Final::Invalid(Rule::Cells);
        }
        if let Some(file) = &write.file {
            if let Err(refusal) = self.attach(record, file) {
                return refusal;
            }
        }
        let number = self.next();
        self.put(record, write.field.clone(), home, write.value.clone(), id);
        Final::Applied {
            number,
            version: id,
        }
    }

    fn rename(&mut self, id: CommandId, rename: &Rename, library: RecordId) -> Final {
        let (record, home) = match self.home(&rename.target, library) {
            Ok(found) => found,
            Err(refusal) => return refusal,
        };
        let mut adds = Vec::new();
        for change in &rename.changes {
            match self.fit(record, &change.field, &change.value, change.base) {
                Fit::Differs => return Final::Conflict,
                Fit::Adds => adds.push(&change.field),
                Fit::Follows | Fit::Holds { .. } => {}
            }
        }
        let bound = matches!(home, Home::Record(_));
        if bound && !adds.is_empty() && self.full(record, &adds) {
            return Final::Invalid(Rule::Cells);
        }
        let number = self.next();
        for change in &rename.changes {
            self.put(record, change.field.clone(), home, change.value.clone(), id);
        }
        Final::Applied {
            number,
            version: id,
        }
    }

    fn attach(&mut self, attachment: RecordId, file: &FileRef) -> Result<(), Final> {
        match self.shelf.stored(&file.digest) {
            Some(size) if size != file.size => return Err(Final::Invalid(Rule::Value)),
            Some(_) => {}
            None => {
                let ready = self.shelf.ready.get_mut(&file.digest);
                let Some(ready) = ready.filter(|ready| !ready.is_empty()) else {
                    return Err(Final::FileMissing);
                };
                let Some(at) = ready.iter().position(|upload| upload.size == file.size) else {
                    return Err(Final::Invalid(Rule::Value));
                };
                self.used.push(ready.remove(at).upload);
            }
        }
        let own = Own {
            digest: file.digest.clone(),
            size: file.size,
            missing: false,
        };
        if let Some(old) = self.shelf.own.insert(attachment, own) {
            if old.digest != file.digest {
                self.retired.push(old.digest);
            }
        }
        self.filed.insert(attachment, file.clone());
        Ok(())
    }

    fn family(&self, record: RecordId) -> Vec<RecordId> {
        let mut below: HashMap<RecordId, Vec<RecordId>> = HashMap::new();
        for ((child, field), cell) in &self.cells {
            let parent = cell.value.as_ref().and_then(Stored::as_parent);
            if let (PARENT, Some(parent)) = (field.as_str(), parent) {
                below.entry(parent).or_default().push(*child);
            }
        }
        let mut found = HashSet::from([record]);
        let mut family = vec![record];
        let mut at = 0;
        while at < family.len() {
            for child in below.get(&family[at]).into_iter().flatten() {
                if found.insert(*child) {
                    family.push(*child);
                }
            }
            at += 1;
        }
        family[1..].sort_by_key(|below| below.uuid().bytes());
        family
    }

    fn digest(&self, family: &[RecordId]) -> [u8; 32] {
        let mut cells: HashMap<RecordId, Vec<(&str, CommandId)>> =
            family.iter().map(|record| (*record, Vec::new())).collect();
        for ((record, field), cell) in &self.cells {
            if let Some(held) = cells.get_mut(record) {
                held.push((field.as_str(), cell.version));
            }
        }
        let mut hash = Sha256::new();
        for (at, record) in family.iter().enumerate() {
            if at > 0 {
                hash.update([0]);
                hash.update(record.uuid().bytes());
            }
            let mut held = cells.remove(record).unwrap_or_default();
            held.sort();
            for (name, version) in held {
                hash.update(name.as_bytes());
                hash.update([0]);
                hash.update(version.uuid().bytes());
            }
        }
        hash.finalize().into()
    }

    fn purge(&mut self, id: CommandId, record: RecordId, sent: &[u8; 32]) -> Final {
        if !matches!(self.life(record), Life::Live(_)) {
            return Final::Gone;
        }
        let family = self.family(record);
        let read = family.iter().all(|member| self.whole.contains(member));
        if !read || self.digest(&family) != *sent {
            return Final::Conflict;
        }
        let number = self.next();
        let homes: Vec<(RecordId, Home)> = family
            .iter()
            .filter_map(|member| {
                let life = self.cells.get(&(*member, Field::listed(PURGED)))?;
                Some((*member, life.home))
            })
            .collect();
        let gone: HashSet<RecordId> = family.into_iter().collect();
        self.cells.retain(|(of, _), _| !gone.contains(of));
        self.written.retain(|(of, _)| !gone.contains(of));
        for (member, home) in homes {
            self.held.remove(&member);
            self.erased.push(member);
            self.filed.remove(&member);
            if let Some(old) = self.shelf.own.remove(&member) {
                self.unfiled.push(member);
                self.retired.push(old.digest);
            }
            self.put(member, Field::listed(PURGED), home, Stored::flag(true), id);
        }
        Final::Applied {
            number,
            version: id,
        }
    }
}

#[derive(Default)]
struct Chain {
    early: HashSet<CommandId>,
    unborn: HashSet<RecordId>,
    touched: HashSet<RecordId>,
    enters: Vec<(RecordId, RecordId)>,
}

impl Chain {
    fn leans(&self, body: &Result<Body, Unfit>, seen: &Seen) -> bool {
        match body {
            Err(unfit) => {
                let on_early = unfit.bases.iter().any(|base| self.early.contains(base));
                on_early || unfit.records.iter().any(|id| self.unborn.contains(id))
            }
            Ok(Body::Create(creation)) => creation
                .parent
                .is_some_and(|parent| self.unborn.contains(&parent)),
            Ok(Body::Write(write)) => {
                let on_early = write.base.is_some_and(|base| self.early.contains(&base));
                let in_unborn =
                    matches!(write.target, Target::Record { id, .. } if self.unborn.contains(&id));
                let names_unborn = match write.needs {
                    Some(Needs::Parent(other) | Needs::Collection(other) | Needs::Item(other)) => {
                        self.unborn.contains(&other)
                    }
                    None => false,
                };
                on_early || in_unborn || names_unborn
            }
            Ok(Body::Rename(rename)) => {
                let on_early = rename
                    .changes
                    .iter()
                    .filter_map(|change| change.base)
                    .any(|base| self.early.contains(&base));
                let in_unborn =
                    matches!(rename.target, Target::Record { id, .. } if self.unborn.contains(&id));
                on_early || in_unborn
            }
            Ok(Body::Purge { record, .. }) => {
                if self.touched.is_empty() {
                    return false;
                }
                let mut family: HashSet<RecordId> = seen.family(*record).into_iter().collect();
                let mut grew = true;
                while grew {
                    grew = false;
                    for (entering, parent) in &self.enters {
                        grew |= family.contains(parent) && family.insert(*entering);
                    }
                }
                self.touched.iter().any(|record| family.contains(record))
            }
        }
    }

    fn note(&mut self, id: CommandId, body: &Result<Body, Unfit>, seen: &Seen) {
        self.early.insert(id);
        match body {
            Ok(Body::Create(creation)) => {
                self.unborn.insert(creation.record);
                self.touched.insert(creation.record);
                if let Some(parent) = creation.parent {
                    self.enters.push((creation.record, parent));
                }
            }
            Ok(Body::Write(Write {
                target: Target::Record { id, .. },
                needs,
                ..
            })) => {
                self.touched.insert(*id);
                if let Some(Needs::Parent(parent)) = needs {
                    self.enters.push((*id, *parent));
                }
            }
            Ok(Body::Rename(Rename {
                target: Target::Record { id, .. },
                ..
            })) => {
                self.touched.insert(*id);
            }
            Ok(Body::Purge { record, .. }) => self.touched.extend(seen.family(*record)),
            Ok(Body::Write(_) | Body::Rename(_)) | Err(_) => {}
        }
    }
}

pub fn decide(seen: &mut Seen, sent: &[Sent], moment: &Moment) -> Vec<Decision> {
    let now = moment.now.0;
    let mut chain = Chain::default();
    let mut decisions = Vec::with_capacity(sent.len());
    for command in sent {
        let Some(id) = CommandId::parse(&command.id) else {
            decisions.push(Decision::Unread(Rule::Id));
            continue;
        };
        let known = seen
            .outcomes
            .get(&id)
            .filter(|known| known.decided.0 + KEPT > now);
        if let Some(known) = known {
            let same = known.account == moment.account && known.fingerprint == command.fingerprint;
            decisions.push(if same {
                Decision::Final(known.result)
            } else {
                Decision::Unread(Rule::Reused)
            });
            continue;
        }
        let Some(Millis(made)) = stamp(id) else {
            decisions.push(Decision::Unread(Rule::Id));
            continue;
        };
        if made > now + AHEAD || chain.leans(&command.body, seen) {
            chain.note(id, &command.body, seen);
            decisions.push(Decision::Early);
            continue;
        }
        if made + VALID <= now {
            decisions.push(Decision::Expired);
            continue;
        }
        let result = match &command.body {
            Err(unfit) => Final::Invalid(unfit.rule),
            Ok(_) if !moment.may_write => Final::Denied,
            Ok(Body::Create(creation)) if creation.record == moment.library => {
                Final::Invalid(Rule::Record)
            }
            Ok(Body::Create(creation)) => seen.create(id, creation),
            Ok(Body::Write(write)) if write.file.is_some() && !moment.may_file => Final::Denied,
            Ok(Body::Write(write)) => seen.write(id, write, moment.library),
            Ok(Body::Rename(rename)) => seen.rename(id, rename, moment.library),
            Ok(Body::Purge { record, digest }) => seen.purge(id, *record, digest),
        };
        seen.outcomes.insert(
            id,
            Remembered {
                account: moment.account,
                fingerprint: command.fingerprint,
                decided: moment.now,
                result,
            },
        );
        seen.fresh.push(id);
        decisions.push(Decision::Final(result));
    }
    decisions
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::model::DAY;
    use crate::sync::parse::tests::one;
    use serde_json::{json, Value};

    const T: i64 = 1_800_000_000_000;
    const LIBRARY: &str = "00000000-0000-4000-8000-00000000001b";
    const ALICE: &str = "00000000-0000-4000-8000-0000000000a1";
    const BOB: &str = "00000000-0000-4000-8000-0000000000b0";

    fn v7(made: i64, n: u16) -> String {
        format!(
            "{:08x}-{:04x}-7{:03x}-8000-{:012x}",
            made >> 16,
            made & 0xffff,
            n & 0xfff,
            n
        )
    }

    fn record(n: u16) -> String {
        v7(T - 1000, 0x800 | n)
    }

    struct Library {
        seen: Seen,
        now: i64,
        account: &'static str,
        may_write: bool,
        may_file: bool,
    }

    impl Library {
        fn new() -> Self {
            Self {
                seen: Seen::at(Number(0)),
                now: T,
                account: ALICE,
                may_write: true,
                may_file: true,
            }
        }

        fn send(&mut self, commands: &[Value]) -> Vec<Decision> {
            let sent: Vec<Sent> = commands
                .iter()
                .map(|command| one(command.clone()).expect("the command is read"))
                .collect();
            let moment = Moment {
                now: Millis(self.now),
                account: UserId::parse(self.account).unwrap(),
                may_write: self.may_write,
                may_file: self.may_file,
                library: RecordId::parse(LIBRARY).unwrap(),
            };
            decide(&mut self.seen, &sent, &moment)
        }

        fn one(&mut self, command: Value) -> Decision {
            self.send(&[command]).remove(0)
        }

        fn version(&self, record: &str, field: &str) -> Option<String> {
            self.seen
                .cells
                .get(&(RecordId::parse(record).unwrap(), Field::listed(field)))
                .map(|cell| cell.version.to_string())
        }

        fn digest(&self, family: &[&str]) -> String {
            let mut family: Vec<RecordId> = family
                .iter()
                .map(|record| RecordId::parse(record).unwrap())
                .collect();
            family[1..].sort_by_key(|record| record.uuid().bytes());
            let mut hash = Sha256::new();
            for (at, record) in family.iter().enumerate() {
                if at > 0 {
                    hash.update([0]);
                    hash.update(record.uuid().bytes());
                }
                let mut cells: Vec<(&str, CommandId)> = self
                    .seen
                    .cells
                    .iter()
                    .filter(|((of, _), _)| of == record)
                    .map(|((_, field), cell)| (field.as_str(), cell.version))
                    .collect();
                cells.sort();
                for (name, version) in cells {
                    hash.update(name.as_bytes());
                    hash.update([0]);
                    hash.update(version.uuid().bytes());
                }
            }
            hash.finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect()
        }

        fn held(&self, record: &str, field: &str) -> Option<(String, String)> {
            let key = (RecordId::parse(record).unwrap(), Field::listed(field));
            let cell = self.seen.cells.get(&key)?;
            let value = cell.value.as_ref()?.as_str().to_owned();
            Some((value, cell.version.to_string()))
        }

        fn lives(&self, record: &str) -> bool {
            matches!(
                self.seen.life(RecordId::parse(record).unwrap()),
                Life::Live(_)
            )
        }
    }

    fn applied(number: i64, version: &str) -> Decision {
        Decision::Final(Final::Applied {
            number: Number(number),
            version: CommandId::parse(version).unwrap(),
        })
    }

    fn create(id: &str, kind: &str, record: &str, parent: Option<&str>, values: Value) -> Value {
        let mut command = json!({"id": id, "type": format!("{kind}.create"), "values": values});
        command[kind] = json!(record);
        if kind != "item" {
            command["parent"] = json!(parent);
        }
        command
    }

    fn set(id: &str, item: &str, value: &str, base: Option<&str>) -> Value {
        json!({"id": id, "type": "item.set", "item": item, "field": "title", "value": value, "base": base})
    }

    fn purge(id: &str, record: &str, digest: &str) -> Value {
        json!({"id": id, "type": "record.purge", "record": record, "base": digest})
    }

    fn moved(id: &str, record: &str, parent: Option<&str>, base: Option<&str>) -> Value {
        json!({"id": id, "type": "record.move", "record": record, "parent": parent, "base": base})
    }

    fn with_item() -> (Library, String, String) {
        let mut library = Library::new();
        let (item, made) = (record(1), v7(T, 1));
        assert_eq!(
            library.one(create(&made, "item", &item, None, json!({"title": "x"}))),
            applied(1, &made)
        );
        (library, item, made)
    }

    #[test]
    fn a_creation_writes_all_its_cells_under_one_number() {
        let (library, item, made) = with_item();
        assert_eq!(library.seen.head, Number(1));
        for field in ["purged", "title"] {
            assert_eq!(library.version(&item, field), Some(made.clone()), "{field}");
        }
        assert_eq!(library.version(&item, "parent"), None);
    }

    #[test]
    fn a_base_that_is_the_version_of_the_cell_writes_under_the_next_number() {
        let (mut library, item, made) = with_item();
        let edit = v7(T, 2);
        assert_eq!(
            library.one(set(&edit, &item, "y", Some(&made))),
            applied(2, &edit)
        );
        assert_eq!(library.version(&item, "title"), Some(edit));
        let first = v7(T, 3);
        let never_set = json!({"id": first, "type": "item.set", "item": item, "field": "date", "value": "2020", "base": null});
        assert_eq!(library.one(never_set), applied(3, &first));
    }

    #[test]
    fn a_stale_base_with_another_value_is_a_conflict() {
        let (mut library, item, made) = with_item();
        let (theirs, mine) = (v7(T, 2), v7(T, 3));
        library.one(set(&theirs, &item, "y", Some(&made)));
        assert_eq!(
            library.one(set(&mine, &item, "z", Some(&made))),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(library.version(&item, "title"), Some(theirs));
        assert_eq!(library.seen.head, Number(2));
        let unset = json!({"id": v7(T, 4), "type": "item.set", "item": item, "field": "date", "value": "2020", "base": made});
        assert_eq!(library.one(unset), Decision::Final(Final::Conflict));
    }

    #[test]
    fn a_stale_base_with_an_equal_value_is_applied_with_the_version_of_the_cell() {
        let (mut library, item, made) = with_item();
        let (theirs, mine, next) = (v7(T, 2), v7(T, 3), v7(T, 4));
        library.one(set(&theirs, &item, "y", Some(&made)));
        assert_eq!(
            library.one(set(&mine, &item, "y", Some(&made))),
            applied(2, &theirs)
        );
        assert_eq!(library.version(&item, "title"), Some(theirs.clone()));
        assert_eq!(library.seen.head, Number(2));
        assert_eq!(
            library.one(set(&next, &item, "z", Some(&theirs))),
            applied(3, &next)
        );
    }

    #[test]
    fn a_remembered_command_gets_its_first_answer_and_changes_nothing() {
        let (mut library, item, made) = with_item();
        let (edit, later) = (v7(T, 2), v7(T, 3));
        let first = set(&edit, &item, "y", Some(&made));
        assert_eq!(library.one(first.clone()), applied(2, &edit));
        library.one(set(&later, &item, "z", Some(&edit)));
        assert_eq!(library.one(first.clone()), applied(2, &edit));
        assert_eq!(library.version(&item, "title"), Some(later));
        assert_eq!(library.seen.head, Number(3));
        assert_eq!(
            library.send(&[first.clone(), first]),
            [applied(2, &edit); 2]
        );
    }

    #[test]
    fn an_id_of_another_account_or_for_another_cell_or_value_is_invalid() {
        let (mut library, item, made) = with_item();
        let edit = v7(T, 2);
        library.one(set(&edit, &item, "y", Some(&made)));
        assert_eq!(
            library.one(set(&edit, &item, "z", Some(&made))),
            Decision::Unread(Rule::Reused)
        );
        let other_cell = json!({"id": edit, "type": "item.set", "item": item, "field": "date", "value": "y", "base": null});
        assert_eq!(library.one(other_cell), Decision::Unread(Rule::Reused));
        library.account = BOB;
        assert_eq!(
            library.one(set(&edit, &item, "y", Some(&made))),
            Decision::Unread(Rule::Reused)
        );
        library.account = ALICE;
        assert_eq!(
            library.one(set(&edit, &item, "y", Some(&made))),
            applied(2, &edit)
        );
    }

    #[test]
    fn an_id_that_is_no_uuidv7_is_invalid_and_nothing_is_kept() {
        let (mut library, item, made) = with_item();
        for id in ["one", "00000000-0000-4000-8000-000000000001"] {
            assert_eq!(
                library.one(set(id, &item, "y", Some(&made))),
                Decision::Unread(Rule::Id)
            );
        }
        assert_eq!(library.seen.fresh.len(), 1);
        assert_eq!(library.version(&item, "title"), Some(made));
    }

    #[test]
    fn a_command_just_under_90_days_old_is_decided_and_one_of_90_days_is_expired() {
        let (mut library, item, made) = with_item();
        let (young, old) = (v7(T - 90 * DAY + 1, 2), v7(T - 90 * DAY, 3));
        assert_eq!(
            library.one(set(&old, &item, "y", Some(&made))),
            Decision::Expired
        );
        assert_eq!(library.seen.fresh.len(), 1);
        assert_eq!(
            library.one(set(&young, &item, "y", Some(&made))),
            applied(2, &young)
        );
    }

    #[test]
    fn a_command_a_day_ahead_is_decided_and_one_further_ahead_is_early() {
        let (mut library, item, made) = with_item();
        let (ahead, early) = (v7(T + DAY, 2), v7(T + DAY + 1, 3));
        let later = set(&early, &item, "z", Some(&ahead));
        assert_eq!(library.one(later.clone()), Decision::Early);
        assert_eq!(library.seen.fresh.len(), 1);
        assert_eq!(
            library.one(set(&ahead, &item, "y", Some(&made))),
            applied(2, &ahead)
        );
        library.now = T + 1;
        assert_eq!(library.one(later), applied(3, &early));
    }

    #[test]
    fn a_command_that_builds_on_an_early_one_is_early_too() {
        let (mut library, item, made) = with_item();
        let early = v7(T + 2 * DAY, 2);
        let (back, born, child, gone) = (v7(T, 3), v7(T + 2 * DAY, 4), v7(T, 5), v7(T, 6));
        let note = record(2);
        let commands = [
            set(&early, &item, "y", Some(&made)),
            set(&back, &item, "x", Some(&early)),
            create(&born, "note", &note, Some(&item), json!({})),
            json!({"id": child, "type": "note.set_text", "note": note, "text": "t", "base": null}),
            purge(&gone, &item, &"0".repeat(64)),
        ];
        assert_eq!(library.send(&commands), [Decision::Early; 5]);
        assert_eq!(library.seen.head, Number(1));
        library.now = T + 2 * DAY;
        let digest = library.digest(&[&item]);
        let decided = library.send(&commands[..4]);
        assert_eq!(
            decided,
            [
                applied(2, &early),
                applied(3, &back),
                applied(4, &born),
                applied(5, &child)
            ]
        );
        assert_ne!(library.digest(&[&item]), digest);
    }

    #[test]
    fn an_outcome_is_remembered_for_91_days_and_looked_up_before_the_expiry() {
        let (mut library, item, made) = with_item();
        let edit = v7(T, 2);
        let command = set(&edit, &item, "y", Some(&made));
        library.one(command.clone());
        library.now = T + 91 * DAY - 1;
        assert_eq!(library.one(command.clone()), applied(2, &edit));
        library.now = T + 91 * DAY;
        assert_eq!(library.one(command), Decision::Expired);
        assert_eq!(library.seen.head, Number(2));
    }

    #[test]
    fn a_command_dated_a_day_ahead_is_not_decided_again_on_its_last_day() {
        let (mut library, item, made) = with_item();
        let (theirs, mine) = (v7(T, 2), v7(T + DAY, 3));
        library.one(set(&theirs, &item, "y", Some(&made)));
        let command = set(&mine, &item, "z", Some(&made));
        assert_eq!(
            library.one(command.clone()),
            Decision::Final(Final::Conflict)
        );
        library.now = T + 90 * DAY;
        let same = v7(library.now, 4);
        assert_eq!(
            library.one(set(&same, &item, "z", Some(&theirs))),
            applied(3, &same)
        );
        assert_eq!(library.one(command), Decision::Final(Final::Conflict));
    }

    #[test]
    fn an_account_that_may_not_write_is_denied_for_good() {
        let (mut library, item, made) = with_item();
        let edit = v7(T, 2);
        let command = set(&edit, &item, "y", Some(&made));
        library.may_write = false;
        assert_eq!(library.one(command.clone()), Decision::Final(Final::Denied));
        library.may_write = true;
        assert_eq!(library.one(command), Decision::Final(Final::Denied));
        assert_eq!(library.version(&item, "title"), Some(made));
    }

    #[test]
    fn a_record_cannot_take_the_id_of_the_library() {
        let mut library = Library::new();
        assert_eq!(
            library.one(create(&v7(T, 1), "item", LIBRARY, None, json!({}))),
            Decision::Final(Final::Invalid(Rule::Record))
        );
        assert_eq!(library.version(LIBRARY, PURGED), None);
    }

    #[test]
    fn a_record_is_created_once() {
        let (mut library, item, _) = with_item();
        let again = create(&v7(T, 2), "item", &item, None, json!({"title": "x"}));
        assert_eq!(library.one(again), Decision::Final(Final::Conflict));
        let digest = library.digest(&[&item]);
        let gone = v7(T, 3);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(2, &gone));
        let after = create(&v7(T, 4), "item", &item, None, json!({}));
        assert_eq!(library.one(after), Decision::Final(Final::Gone));
    }

    #[test]
    fn a_purge_needs_the_digest_of_all_cells_and_leaves_the_tombstone() {
        let (mut library, item, made) = with_item();
        let seen = library.digest(&[&item]);
        let theirs = v7(T, 2);
        library.one(json!({"id": theirs, "type": "item.tag", "item": item, "tag": "a", "present": true, "base": null}));
        assert_eq!(
            library.one(purge(&v7(T, 3), &item, &seen)),
            Decision::Final(Final::Conflict)
        );
        let (gone, late) = (v7(T, 4), v7(T, 5));
        let digest = library.digest(&[&item]);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(3, &gone));
        assert_eq!(library.version(&item, "purged"), Some(gone));
        assert_eq!(library.version(&item, "title"), None);
        assert_eq!(
            library.one(set(&late, &item, "y", Some(&made))),
            Decision::Final(Final::Gone)
        );
    }

    #[test]
    fn a_child_and_a_purge_refuse_each_other() {
        let (mut library, item, _) = with_item();
        let note = record(2);
        let digest = library.digest(&[&item]);
        let born = create(&v7(T, 2), "note", &note, Some(&item), json!({"text": "t"}));
        assert!(matches!(
            library.one(born),
            Decision::Final(Final::Applied { .. })
        ));
        assert_eq!(
            library.one(purge(&v7(T, 3), &item, &digest)),
            Decision::Final(Final::Conflict)
        );
        let away = v7(T, 4);
        assert_eq!(
            library.one(moved(&away, &note, None, Some(&v7(T, 2)))),
            applied(3, &away)
        );
        let gone = v7(T, 5);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(4, &gone));
        assert_eq!(
            library.one(moved(&v7(T, 6), &note, Some(&item), Some(&away))),
            Decision::Final(Final::Gone)
        );
        let late = create(&v7(T, 7), "note", &record(3), Some(&item), json!({}));
        assert_eq!(library.one(late), Decision::Final(Final::Gone));
        let lost = create(&v7(T, 8), "note", &record(4), Some(&record(9)), json!({}));
        assert_eq!(library.one(lost), Decision::Final(Final::Gone));
    }

    fn text(id: &str, note: &str, text: &str, base: Option<&str>) -> Value {
        json!({"id": id, "type": "note.set_text", "note": note, "text": text, "base": base})
    }

    fn with_family() -> (Library, [String; 4]) {
        let (mut library, item, _) = with_item();
        let (note, paper, mark) = (record(2), record(3), record(4));
        library.send(&[
            create(&v7(T, 2), "note", &note, Some(&item), json!({"text": "t"})),
            create(&v7(T, 3), "attachment", &paper, Some(&item), json!({})),
            create(&v7(T, 4), "annotation", &mark, Some(&paper), json!({})),
        ]);
        assert_eq!(library.seen.head, Number(4));
        (library, [item, note, paper, mark])
    }

    #[test]
    fn a_purge_takes_the_records_below_under_one_number() {
        let (mut library, family) = with_family();
        let [item, note, paper, mark] = &family;
        let digest = library.digest(&[item, note, paper, mark]);
        let gone = v7(T, 5);
        assert_eq!(library.one(purge(&gone, item, &digest)), applied(5, &gone));
        assert_eq!(library.seen.head, Number(5));
        for record in &family {
            assert_eq!(library.version(record, "purged"), Some(gone.clone()));
            assert!(!library.lives(record), "{record}");
        }
        assert_eq!(library.version(item, "title"), None);
        assert_eq!(library.version(note, "text"), None);
        assert_eq!(library.version(mark, "parent"), None);
        assert_eq!(
            library.one(text(&v7(T, 6), note, "u", Some(&v7(T, 2)))),
            Decision::Final(Final::Gone)
        );
        let numbers: HashSet<Number> = library
            .seen
            .into_writes()
            .puts
            .iter()
            .map(|put| put.number)
            .collect();
        assert_eq!(numbers, HashSet::from([Number(5)]));
    }

    #[test]
    fn a_purge_of_a_record_below_leaves_the_records_above_and_beside_it() {
        let (mut library, [item, note, paper, mark]) = with_family();
        let digest = library.digest(&[&paper, &mark]);
        let gone = v7(T, 5);
        assert_eq!(
            library.one(purge(&gone, &paper, &digest)),
            applied(5, &gone)
        );
        assert!(!library.lives(&paper) && !library.lives(&mark));
        assert!(library.lives(&item) && library.lives(&note));
        assert_eq!(library.version(&note, "text"), Some(v7(T, 2)));
        let rest = library.digest(&[&item, &note]);
        let last = v7(T, 6);
        assert_eq!(library.one(purge(&last, &item, &rest)), applied(6, &last));
    }

    #[test]
    fn the_digest_of_a_purge_names_the_cells_of_the_records_below() {
        let (mut library, [item, note, paper, mark]) = with_family();
        let seen = library.digest(&[&item, &note, &paper, &mark]);
        let alone = library.digest(&[&item]);
        assert_eq!(
            library.one(purge(&v7(T, 5), &item, &alone)),
            Decision::Final(Final::Conflict)
        );
        let theirs = v7(T, 6);
        assert_eq!(
            library.one(text(&theirs, &note, "u", Some(&v7(T, 2)))),
            applied(5, &theirs)
        );
        assert_eq!(
            library.one(purge(&v7(T, 7), &item, &seen)),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(library.version(&note, "text"), Some(theirs));
        let late = record(5);
        let born = create(&v7(T, 8), "annotation", &late, Some(&paper), json!({}));
        assert!(matches!(
            library.one(born),
            Decision::Final(Final::Applied { .. })
        ));
        let without = library.digest(&[&item, &note, &paper, &mark]);
        assert_eq!(
            library.one(purge(&v7(T, 9), &item, &without)),
            Decision::Final(Final::Conflict)
        );
        let away = v7(T, 10);
        assert_eq!(
            library.one(moved(&away, &note, None, Some(&v7(T, 2)))),
            applied(7, &away)
        );
        let with_the_note = library.digest(&[&item, &note, &paper, &mark, &late]);
        assert_eq!(
            library.one(purge(&v7(T, 11), &item, &with_the_note)),
            Decision::Final(Final::Conflict)
        );
        let whole = library.digest(&[&item, &paper, &mark, &late]);
        let gone = v7(T, 12);
        assert_eq!(library.one(purge(&gone, &item, &whole)), applied(8, &gone));
        assert!(library.lives(&note));
        assert!(!library.lives(&late));
    }

    #[test]
    fn a_purge_that_is_refused_deletes_no_record_below() {
        let (mut library, [item, note, paper, mark]) = with_family();
        let seen = library.digest(&[&item, &note, &paper, &mark]);
        let theirs = v7(T, 5);
        assert_eq!(
            library.one(set(&theirs, &item, "y", Some(&v7(T, 1)))),
            applied(5, &theirs)
        );
        assert_eq!(
            library.one(purge(&v7(T, 6), &item, &seen)),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(library.seen.head, Number(5));
        for record in [&item, &note, &paper, &mark] {
            assert!(library.lives(record), "{record}");
        }
        assert_eq!(library.version(&note, "text"), Some(v7(T, 2)));
        assert_eq!(library.version(&mark, "parent"), Some(v7(T, 4)));
        let writes = library.seen.into_writes();
        assert!(writes.erased.is_empty());
        assert!(writes
            .puts
            .iter()
            .all(|put| put.value != Stored::flag(true)));
    }

    #[test]
    fn a_purge_is_refused_when_a_record_below_was_not_read_in_full() {
        let (mut library, item, made) = with_item();
        let stray = RecordId::parse(&record(7)).unwrap();
        let home = Home::Record(Kind::Note);
        let cell = |value: Stored| Cell {
            home,
            version: CommandId::parse(&made).unwrap(),
            number: Number(1),
            value: Some(value),
        };
        library
            .seen
            .hold(stray, Field::listed(PURGED), cell(Stored::flag(false)));
        let inside = Stored::parent(Some(RecordId::parse(&item).unwrap()));
        library
            .seen
            .hold(stray, Field::listed(PARENT), cell(inside));
        let digest = library.digest(&[&item, &record(7)]);
        assert_eq!(
            library.one(purge(&v7(T, 2), &item, &digest)),
            Decision::Final(Final::Conflict)
        );
        library.seen.read_in_full(stray);
        let gone = v7(T, 3);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(2, &gone));
    }

    #[test]
    fn the_digest_of_a_family_is_the_one_that_the_api_documents() {
        let mut library = Library::new();
        let item = record(1);
        let note = "01a28dc0-1f4e-7c3a-9d52-6b8e0a7f4c19";
        let paper = "01a28dbf-9c2d-7b15-a8f4-3e6d1c9b5a72";
        let decided = library.send(&[
            create(
                "01a28dbe-7901-7b6e-a3d2-4c8e1f5a9b70",
                "item",
                &item,
                None,
                json!({"type": "book"}),
            ),
            set("01a28dbf-63a8-74d9-8f1b-7a2c9e4d6b35", &item, "x", None),
            json!({"id": "01a28dbf-63a9-7e20-b46c-1d8f3a5c7e92", "type": "item.tag", "item": item,
                "tag": "to read", "present": true, "base": null}),
            create(
                "01a28dbf-9c2e-7d40-b7a5-4f8e2d0c6b93",
                "attachment",
                paper,
                Some(&item),
                json!({}),
            ),
            create(
                "01a28dc0-1f4f-7a81-8e63-2c9d5b7a1f04",
                "note",
                note,
                Some(&item),
                json!({"text": "t"}),
            ),
        ]);
        assert!(decided
            .iter()
            .all(|decision| matches!(decision, Decision::Final(Final::Applied { .. }))));
        let alone = "54e51999ee2ed2e4b58e7e025595771f402bc166946d38b8e56df84521621457";
        let family = "94db7f048a0c1524e2ade354ff1abc3deca554c9d2f84c379c35ebb3e2ae960a";
        assert_eq!(library.digest(&[&item]), alone);
        assert_eq!(library.digest(&[&item, note, paper]), family);
        assert_eq!(
            library.one(purge(&v7(T, 1), &item, alone)),
            Decision::Final(Final::Conflict)
        );
        let gone = v7(T, 2);
        assert_eq!(library.one(purge(&gone, &item, family)), applied(6, &gone));
    }

    #[test]
    fn a_purge_is_early_when_an_early_command_touches_a_record_below() {
        let (mut library, [item, note, paper, mark]) = with_family();
        let digest = library.digest(&[&item, &note, &paper, &mark]);
        let ahead = T + 2 * DAY;
        let gone = purge(&v7(T, 6), &item, &digest);
        let edit = text(&v7(ahead, 5), &note, "u", Some(&v7(T, 2)));
        assert_eq!(library.send(&[edit, gone.clone()]), [Decision::Early; 2]);
        let born = create(
            &v7(ahead, 7),
            "annotation",
            &record(5),
            Some(&paper),
            json!({}),
        );
        assert_eq!(library.send(&[born, gone.clone()]), [Decision::Early; 2]);
        let stray = record(6);
        library.one(create(&v7(T, 8), "note", &stray, None, json!({})));
        let enters = moved(&v7(ahead, 9), &stray, Some(&item), Some(&v7(T, 8)));
        assert_eq!(library.send(&[enters, gone.clone()]), [Decision::Early; 2]);
        let part = purge(&v7(ahead, 10), &paper, &library.digest(&[&paper, &mark]));
        assert_eq!(
            library.send(&[part.clone(), gone.clone()]),
            [Decision::Early; 2]
        );
        let leaf = purge(&v7(T, 11), &mark, &library.digest(&[&mark]));
        assert_eq!(library.send(&[part, leaf]), [Decision::Early; 2]);
        assert_eq!(library.seen.head, Number(5));
        assert_eq!(library.one(gone), applied(6, &v7(T, 6)));
    }

    #[test]
    fn a_purge_retires_the_files_of_the_attachments_below() {
        let (mut library, [item, note, paper, mark]) = with_family();
        ready(&mut library, 'a', 1, 3);
        let filed = v7(T, 5);
        assert_eq!(
            library.one(file(&filed, &paper, 'a', 3, None)),
            applied(5, &filed)
        );
        let digest = library.digest(&[&item, &note, &paper, &mark]);
        let gone = v7(T, 6);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(6, &gone));
        assert_eq!(library.seen.retired, [sha('a')]);
        assert_eq!(library.seen.unfiled, [RecordId::parse(&paper).unwrap()]);
        assert!(library.seen.filed.is_empty());
    }

    #[test]
    fn a_note_holds_attachments_and_no_other_kind() {
        let (mut library, [_, note, ..]) = with_family();
        let picture = record(5);
        let born = v7(T, 5);
        assert_eq!(
            library.one(create(
                &born,
                "attachment",
                &picture,
                Some(&note),
                json!({})
            )),
            applied(5, &born)
        );
        for (n, kind, parent) in [
            (6, "note", &note),
            (7, "annotation", &note),
            (8, "collection", &note),
            (9, "note", &picture),
            (10, "attachment", &picture),
        ] {
            assert_eq!(
                library.one(create(&v7(T, n), kind, &record(n), Some(parent), json!({}))),
                Decision::Final(Final::Invalid(Rule::Parent)),
                "{kind}"
            );
        }
        assert_eq!(
            library.one(moved(&v7(T, 13), &note, Some(&picture), Some(&v7(T, 2)))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
    }

    fn typed(mut command: Value, content_type: &str) -> Value {
        command["content_type"] = json!(content_type);
        command
    }

    fn with_picture() -> (Library, [String; 4], String, String) {
        let (mut library, family) = with_family();
        let (picture, born) = (record(5), v7(T, 5));
        assert_eq!(
            library.one(create(
                &born,
                "attachment",
                &picture,
                Some(&family[1]),
                json!({"title": "a.png"})
            )),
            applied(5, &born)
        );
        (library, family, picture, born)
    }

    #[test]
    fn the_file_of_an_attachment_below_a_note_is_an_image() {
        let (mut library, _, picture, _) = with_picture();
        ready(&mut library, 'a', 1, 3);
        ready(&mut library, 'b', 2, 3);
        for (n, other) in [
            (6, "application/pdf"),
            (7, "IMAGE/png"),
            (8, "text/image/png"),
        ] {
            assert_eq!(
                library.one(typed(file(&v7(T, n), &picture, 'a', 3, None), other)),
                Decision::Final(Final::Invalid(Rule::Parent)),
                "{other}"
            );
        }
        assert!(library.seen.used.is_empty());
        assert!(library.seen.filed.is_empty());
        let first = v7(T, 9);
        assert_eq!(
            library.one(typed(file(&first, &picture, 'a', 3, None), "image/png")),
            applied(6, &first)
        );
        assert_eq!(
            library.one(file(&v7(T, 10), &picture, 'b', 3, Some(&first))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        assert_eq!(
            library.one(file(&v7(T, 11), &picture, 'a', 3, None)),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        let held = RecordId::parse(&picture).unwrap();
        assert_eq!(library.seen.filed[&held].content_type, "image/png");
        assert_eq!(library.seen.used, [upload(1)]);
        assert!(library.seen.retired.is_empty());
        let second = v7(T, 12);
        assert_eq!(
            library.one(typed(
                file(&second, &picture, 'b', 3, Some(&first)),
                "image/jpeg"
            )),
            applied(7, &second)
        );
    }

    #[test]
    fn a_file_of_any_type_goes_below_an_item_or_below_nothing() {
        let (mut library, [_, _, paper, _]) = with_family();
        let alone = record(5);
        library.one(create(&v7(T, 5), "attachment", &alone, None, json!({})));
        ready(&mut library, 'a', 1, 3);
        ready(&mut library, 'a', 2, 3);
        let (one, two) = (v7(T, 6), v7(T, 7));
        assert_eq!(
            library.send(&[
                file(&one, &paper, 'a', 3, None),
                file(&two, &alone, 'a', 3, None)
            ]),
            [applied(6, &one), applied(7, &two)]
        );
    }

    #[test]
    fn an_attachment_below_a_note_holds_no_annotation() {
        let (mut library, [_, _, paper, _], picture, _) = with_picture();
        assert_eq!(
            library.one(create(
                &v7(T, 6),
                "annotation",
                &record(6),
                Some(&picture),
                json!({})
            )),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        let beside = v7(T, 7);
        assert_eq!(
            library.one(create(
                &beside,
                "annotation",
                &record(7),
                Some(&paper),
                json!({})
            )),
            applied(6, &beside)
        );
    }

    #[test]
    fn an_attachment_below_a_note_stays_there_and_no_other_enters() {
        let (mut library, [item, note, paper, _], picture, born) = with_picture();
        let other = record(6);
        library.one(create(&v7(T, 6), "item", &other, None, json!({})));
        for (n, parent) in [(7, Some(&item)), (8, None), (9, Some(&other))] {
            assert_eq!(
                library.one(moved(
                    &v7(T, n),
                    &picture,
                    parent.map(String::as_str),
                    Some(&born)
                )),
                Decision::Final(Final::Invalid(Rule::Parent)),
                "{parent:?}"
            );
        }
        assert_eq!(library.version(&picture, "parent"), Some(born.clone()));
        assert_eq!(
            library.one(moved(&v7(T, 10), &paper, Some(&note), Some(&v7(T, 3)))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        let away = v7(T, 11);
        assert_eq!(
            library.one(moved(&away, &paper, Some(&other), Some(&v7(T, 3)))),
            applied(7, &away)
        );
        let moves = v7(T, 12);
        assert_eq!(
            library.one(moved(&moves, &note, Some(&other), Some(&v7(T, 2)))),
            applied(8, &moves)
        );
        assert_eq!(
            library.one(moved(&v7(T, 13), &picture, Some(&item), Some(&born))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
    }

    #[test]
    fn an_attachment_takes_no_tag_no_collection_and_no_link() {
        let (mut library, [item, ..], picture, _) = with_picture();
        let shelf = record(6);
        library.one(create(
            &v7(T, 6),
            "collection",
            &shelf,
            None,
            json!({"name": "s"}),
        ));
        let commands = [
            json!({"type": "item.tag", "item": picture, "tag": "to read", "present": true, "base": null}),
            json!({"type": "item.collect", "item": picture, "collection": shelf, "present": true, "base": null}),
            json!({"type": "item.link", "item": picture, "other": item, "present": true, "base": null}),
        ];
        for (n, mut command) in commands.into_iter().enumerate() {
            command["id"] = json!(v7(T, 7 + n as u16));
            assert_eq!(
                library.one(command.clone()),
                Decision::Final(Final::Invalid(Rule::Kind)),
                "{command}"
            );
        }
    }

    fn address(id: &str, attachment: &str, value: &str, base: Option<&str>) -> Value {
        json!({"id": id, "type": "attachment.set", "attachment": attachment,
            "field": "url", "value": value, "base": base})
    }

    const PAGE: &str = "https://example.org/paper";

    #[test]
    fn an_attachment_below_a_note_is_no_link() {
        let (mut library, [_, note, paper, _], picture, born) = with_picture();
        let link = record(6);
        assert_eq!(
            library.one(create(
                &v7(T, 6),
                "attachment",
                &link,
                Some(&note),
                json!({"title": "a page", "url": PAGE})
            )),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        assert!(!library.lives(&link));
        for (n, base) in [(7, None), (8, Some(born.as_str()))] {
            assert_eq!(
                library.one(address(&v7(T, n), &picture, PAGE, base)),
                Decision::Final(Final::Invalid(Rule::Parent)),
                "{base:?}"
            );
        }
        assert_eq!(library.version(&picture, "url"), None);
        assert_eq!(library.seen.head, Number(5));
        let (late, made) = (record(9), v7(T, 9));
        assert_eq!(
            library.send(&[
                create(&made, "attachment", &late, Some(&note), json!({})),
                address(&v7(T, 10), &late, PAGE, None),
            ]),
            [
                applied(6, &made),
                Decision::Final(Final::Invalid(Rule::Parent))
            ]
        );
        let beside = v7(T, 11);
        assert_eq!(
            library.one(address(&beside, &paper, PAGE, None)),
            applied(7, &beside)
        );
    }

    #[test]
    fn an_empty_address_below_a_note_is_no_link() {
        let (mut library, [_, note, ..], picture, _) = with_picture();
        let (empty, cleared) = (v7(T, 6), v7(T, 7));
        assert_eq!(
            library.send(&[
                create(
                    &empty,
                    "attachment",
                    &record(6),
                    Some(&note),
                    json!({"url": ""})
                ),
                address(&cleared, &picture, "", None),
            ]),
            [applied(6, &empty), applied(7, &cleared)]
        );
        assert_eq!(
            library.one(address(&v7(T, 8), &picture, PAGE, Some(&cleared))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
    }

    #[test]
    fn a_move_of_an_attachment_to_the_note_above_it_is_applied() {
        let (mut library, [_, note, ..], picture, born) = with_picture();
        assert_eq!(
            library.one(moved(&v7(T, 6), &picture, Some(&note), None)),
            applied(5, &born)
        );
        let again = v7(T, 7);
        assert_eq!(
            library.one(moved(&again, &picture, Some(&note), Some(&born))),
            applied(6, &again)
        );
        assert_eq!(
            library.one(moved(&v7(T, 8), &picture, Some(&note), Some(&born))),
            applied(6, &again)
        );
    }

    #[test]
    fn a_purge_of_a_note_retires_the_files_of_its_attachments() {
        for of_the_item in [false, true] {
            let (mut library, [item, note, paper, mark]) = with_family();
            ready(&mut library, 'a', 1, 3);
            let picture = record(5);
            library.send(&[
                create(
                    &v7(T, 5),
                    "attachment",
                    &picture,
                    Some(&note),
                    json!({"title": "a.png"}),
                ),
                typed(file(&v7(T, 7), &picture, 'a', 3, None), "image/png"),
            ]);
            assert_eq!(library.seen.head, Number(6));
            let below = [&note, &picture];
            let whole = [&item, &note, &paper, &mark, &picture];
            let taken: &[&String] = if of_the_item { &whole } else { &below };
            let named: Vec<&str> = taken.iter().map(|record| record.as_str()).collect();
            let digest = library.digest(&named);
            let gone = v7(T, 8);
            assert_eq!(
                library.one(purge(&gone, taken[0], &digest)),
                applied(7, &gone)
            );
            for record in whole {
                assert_eq!(library.lives(record), !taken.contains(&record), "{record}");
            }
            assert_eq!(library.seen.retired, [sha('a')]);
            assert_eq!(library.seen.unfiled, [RecordId::parse(&picture).unwrap()]);
        }
    }

    #[test]
    fn a_move_follows_the_base_and_refuses_a_cycle_and_a_parent_of_another_kind() {
        let mut library = Library::new();
        let (a, b, c, item) = (record(1), record(2), record(3), record(4));
        let (made_a, made_b, made_c) = (v7(T, 1), v7(T, 2), v7(T, 3));
        library.send(&[
            create(&made_a, "collection", &a, None, json!({"name": "a"})),
            create(&made_b, "collection", &b, Some(&a), json!({"name": "b"})),
            create(&made_c, "collection", &c, Some(&b), json!({"name": "c"})),
            create(&v7(T, 4), "item", &item, None, json!({})),
        ]);
        for (n, parent) in [(5, &c), (6, &a)] {
            assert_eq!(
                library.one(moved(&v7(T, n), &a, Some(parent), Some(&made_a))),
                Decision::Final(Final::Invalid(Rule::Cycle))
            );
        }
        assert_eq!(
            library.one(moved(&v7(T, 7), &c, Some(&item), Some(&made_c))),
            Decision::Final(Final::Invalid(Rule::Parent))
        );
        assert_eq!(
            library.one(moved(&v7(T, 8), &item, None, None)),
            Decision::Final(Final::Invalid(Rule::Kind))
        );
        let first = v7(T, 9);
        assert_eq!(
            library.one(moved(&first, &c, Some(&a), Some(&made_c))),
            applied(5, &first)
        );
        assert_eq!(
            library.one(moved(&v7(T, 10), &c, Some(&b), Some(&made_c))),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(
            library.one(moved(&v7(T, 11), &c, Some(&a), Some(&made_c))),
            applied(5, &first)
        );
        let under = v7(T, 12);
        assert_eq!(
            library.one(moved(&under, &b, Some(&c), Some(&made_b))),
            applied(6, &under)
        );
        assert_eq!(
            library.one(moved(&v7(T, 13), &c, Some(&b), Some(&first))),
            Decision::Final(Final::Invalid(Rule::Cycle))
        );
    }

    #[test]
    fn the_trash_follows_the_base() {
        let (mut library, item, _) = with_item();
        let trash = |id: &str, trashed: bool, base: Option<&str>| json!({"id": id, "type": "record.trash", "record": item, "trashed": trashed, "base": base});
        let first = v7(T, 2);
        assert_eq!(library.one(trash(&first, true, None)), applied(2, &first));
        assert_eq!(
            library.one(trash(&v7(T, 3), false, None)),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(
            library.one(trash(&v7(T, 4), true, None)),
            applied(2, &first)
        );
        let out = v7(T, 5);
        assert_eq!(
            library.one(trash(&out, false, Some(&first))),
            applied(3, &out)
        );
    }

    #[test]
    fn a_membership_needs_its_other_end_and_a_colour_is_a_cell_of_the_library() {
        let (mut library, item, _) = with_item();
        let (other, shelf) = (record(2), record(3));
        library.send(&[
            create(&v7(T, 2), "item", &other, None, json!({})),
            create(&v7(T, 3), "collection", &shelf, None, json!({"name": "s"})),
        ]);
        let collect = |id: &str, collection: &str| json!({"id": id, "type": "item.collect", "item": item, "collection": collection, "present": true, "base": null});
        assert_eq!(
            library.one(collect(&v7(T, 4), &record(9))),
            Decision::Final(Final::Gone)
        );
        assert_eq!(
            library.one(collect(&v7(T, 5), &other)),
            Decision::Final(Final::Invalid(Rule::Kind))
        );
        let put = v7(T, 6);
        assert_eq!(library.one(collect(&put, &shelf)), applied(4, &put));
        let link = v7(T, 7);
        let linked = json!({"id": link, "type": "item.link", "item": other, "other": item, "present": true, "base": null});
        assert_eq!(library.one(linked), applied(5, &link));
        assert_eq!(library.version(&item, &format!("link:{other}")), Some(link));
        let colour = v7(T, 8);
        let coloured = json!({"id": colour, "type": "tag.color", "tag": "to read", "color": "#ff8800", "base": null});
        assert_eq!(library.one(coloured), applied(6, &colour));
        assert_eq!(library.version(LIBRARY, "color:to read"), Some(colour));
    }

    fn tagged(id: &str, item: &str, tag: &str, present: bool, base: Option<&str>) -> Value {
        json!({"id": id, "type": "item.tag", "item": item, "tag": tag, "present": present, "base": base})
    }

    fn linked(id: &str, item: &str, other: &str) -> Value {
        json!({"id": id, "type": "item.link", "item": item, "other": other, "present": true, "base": null})
    }

    fn binned(id: &str, record: &str, trashed: bool, base: Option<&str>) -> Value {
        json!({"id": id, "type": "record.trash", "record": record, "trashed": trashed, "base": base})
    }

    fn dated(id: &str, item: &str) -> Value {
        json!({"id": id, "type": "item.set", "item": item, "field": "date", "value": "2020", "base": null})
    }

    fn holding(library: &mut Library, record: &str, cells: usize) {
        library.seen.count(RecordId::parse(record).unwrap(), cells);
    }

    const FULL: Decision = Decision::Final(Final::Invalid(Rule::Cells));

    #[test]
    fn a_record_takes_cells_up_to_the_number_that_a_purge_reads_and_the_next_one_is_refused_alone()
    {
        let (mut library, item, made) = with_item();
        let (above, shelf, bin) = (record(2), record(3), v7(T, 4));
        library.send(&[
            create(&v7(T, 2), "item", &above, None, json!({})),
            create(&v7(T, 3), "collection", &shelf, None, json!({"name": "s"})),
            binned(&bin, &item, true, None),
        ]);
        let tags: Vec<Value> = (0..MAX_CELLS_READ - 3)
            .map(|n| tagged(&v7(T + 1, n as u16), &item, &format!("t{n}"), true, None))
            .collect();
        let head = 4 + tags.len() as i64;
        let taken = library.send(&tags);
        assert_eq!(taken.last(), Some(&applied(head, &v7(T + 1, 9996))));
        assert!(!taken.contains(&FULL));

        let (first, removed, restored, title) = (v7(T + 1, 0), v7(T, 10), v7(T, 11), v7(T, 12));
        let decisions = library.send(&[
            tagged(&v7(T, 5), &item, "one more", true, None),
            tagged(&v7(T, 6), &item, "never there", false, None),
            json!({"id": v7(T, 7), "type": "item.collect", "item": item, "collection": shelf, "present": true, "base": null}),
            linked(&v7(T, 8), &above, &item),
            dated(&v7(T, 9), &item),
            tagged(&removed, &item, "t0", false, Some(&first)),
            binned(&restored, &item, false, Some(&bin)),
            set(&title, &item, "y", Some(&made)),
        ]);
        assert_eq!(
            decisions,
            [
                FULL,
                FULL,
                FULL,
                FULL,
                FULL,
                applied(head + 1, &removed),
                applied(head + 2, &restored),
                applied(head + 3, &title),
            ]
        );
        for never in ["tag:one more", "tag:never there", "date"] {
            assert_eq!(library.version(&item, never), None, "{never}");
        }
        assert_eq!(library.version(&item, &format!("link:{above}")), None);
        assert_eq!(
            library.one(tagged(&v7(T, 13), &item, "later", true, None)),
            FULL
        );

        let gone = v7(T, 14);
        let digest = library.digest(&[&item]);
        assert_eq!(
            library.one(purge(&gone, &item, &digest)),
            applied(head + 4, &gone)
        );
    }

    #[test]
    fn one_cell_is_kept_for_the_trash_while_a_record_was_never_there() {
        let (mut library, item, _) = with_item();
        let note = record(2);
        library.one(create(&v7(T, 2), "note", &note, None, json!({})));
        holding(&mut library, &item, MAX_CELLS_READ - 2);
        holding(&mut library, &note, MAX_CELLS_READ - 1);
        let (last, bin) = (v7(T, 3), v7(T, 7));
        assert_eq!(
            library.send(&[
                tagged(&last, &item, "last", true, None),
                tagged(&v7(T, 4), &item, "one more", true, None),
                dated(&v7(T, 5), &item),
                json!({"id": v7(T, 6), "type": "note.set_text", "note": note, "text": "t", "base": null}),
                binned(&bin, &item, true, None),
                tagged(&v7(T, 8), &item, "after the trash", true, None),
            ]),
            [
                applied(3, &last),
                FULL,
                FULL,
                FULL,
                applied(4, &bin),
                FULL
            ]
        );
        let digest = library.digest(&[&item]);
        let gone = v7(T, 9);
        assert_eq!(library.one(purge(&gone, &item, &digest)), applied(5, &gone));
    }

    #[test]
    fn a_record_at_the_number_or_past_it_takes_no_cell_and_changes_the_ones_it_has() {
        let (mut library, item, made) = with_item();
        for (n, cells) in [(0, MAX_CELLS_READ), (2, MAX_CELLS_READ + 1)] {
            holding(&mut library, &item, cells);
            assert_eq!(
                library.send(&[
                    binned(&v7(T, 2 + n), &item, true, None),
                    tagged(&v7(T, 3 + n), &item, "t", true, None),
                ]),
                [FULL, FULL],
                "{cells}"
            );
        }
        let title = v7(T, 6);
        assert_eq!(
            library.one(set(&title, &item, "y", Some(&made))),
            applied(2, &title)
        );
    }

    #[test]
    fn a_link_costs_a_cell_of_the_item_with_the_lower_id_and_none_of_the_other() {
        let (mut library, low, _) = with_item();
        let high = record(2);
        library.send(&[
            create(&v7(T, 2), "item", &high, None, json!({})),
            binned(&v7(T, 3), &low, true, None),
        ]);
        holding(&mut library, &low, MAX_CELLS_READ - 1);
        holding(&mut library, &high, MAX_CELLS_READ);
        let link = v7(T, 4);
        assert_eq!(
            library.send(&[
                linked(&link, &high, &low),
                tagged(&v7(T, 5), &low, "t", true, None),
            ]),
            [applied(4, &link), FULL]
        );
        assert_eq!(library.version(&low, &format!("link:{high}")), Some(link));
    }

    #[test]
    fn the_commands_of_one_request_fill_a_record_and_the_next_one_is_refused_alone() {
        let (mut library, item, made) = with_item();
        holding(&mut library, &item, MAX_CELLS_READ - 3);
        let (first, second, title) = (v7(T, 2), v7(T, 3), v7(T, 5));
        assert_eq!(
            library.send(&[
                tagged(&first, &item, "a", true, None),
                tagged(&second, &item, "b", true, None),
                tagged(&v7(T, 4), &item, "c", true, None),
                set(&title, &item, "y", Some(&made)),
            ]),
            [
                applied(2, &first),
                applied(3, &second),
                FULL,
                applied(4, &title)
            ]
        );
    }

    fn coloured(id: &str, tag: &str) -> Value {
        json!({"id": id, "type": "tag.color", "tag": tag, "color": "#ff8800", "base": null})
    }

    #[test]
    fn the_cells_of_the_library_are_not_bound_by_the_number_of_a_record() {
        for (n, cells) in [
            (0, MAX_CELLS_READ - 1),
            (2, MAX_CELLS_READ),
            (4, MAX_CELLS_READ + 1),
        ] {
            let mut library = Library::new();
            holding(&mut library, LIBRARY, cells);
            let (colour, next) = (v7(T, 1 + n), v7(T, 3 + n));
            assert_eq!(
                library.send(&[
                    coloured(&colour, "to read"),
                    binned(&v7(T, 2 + n), LIBRARY, true, None),
                    coloured(&next, "read"),
                ]),
                [
                    applied(1, &colour),
                    Decision::Final(Final::Gone),
                    applied(2, &next)
                ],
                "{cells}"
            );
        }
    }

    #[test]
    fn the_cells_of_a_record_are_counted_for_a_write_without_a_base_and_never_those_of_the_library()
    {
        let library = RecordId::parse(LIBRARY).unwrap();
        let (item, other, old, new) = (record(1), record(2), record(3), record(4));
        let seen = v7(T, 5);
        let sent: Vec<Sent> = [
            coloured(&v7(T, 1), "to read"),
            binned(&v7(T, 2), LIBRARY, true, None),
            tagged(&v7(T, 3), &item, "t", true, None),
            tagged(&v7(T, 4), &other, "t", false, Some(&seen)),
            retagged(&v7(T, 6), &other, "t", "u", Some(&seen), Some(&seen)),
            retagged(&v7(T, 7), &old, "t", "u", None, Some(&seen)),
            retagged(&v7(T, 8), &new, "t", "u", Some(&seen), None),
            retagged(&v7(T, 9), LIBRARY, "t", "u", None, None),
            recoloured(&v7(T, 10), "t", "u", "#ff8800", None, None),
        ]
        .into_iter()
        .map(|command| one(command).expect("the command is read"))
        .collect();
        assert_eq!(
            wanted(&sent, library).counted,
            [&item, &old, &new].map(|record| RecordId::parse(record).unwrap())
        );
    }

    fn retagged(
        id: &str,
        item: &str,
        tag: &str,
        to: &str,
        base: Option<&str>,
        to_base: Option<&str>,
    ) -> Value {
        json!({"id": id, "type": "item.retag", "item": item, "tag": tag, "to": to, "base": base, "to_base": to_base})
    }

    fn recoloured(
        id: &str,
        tag: &str,
        to: &str,
        color: &str,
        base: Option<&str>,
        to_base: Option<&str>,
    ) -> Value {
        json!({"id": id, "type": "tag.recolor", "tag": tag, "to": to, "color": color, "base": base, "to_base": to_base})
    }

    fn painted(id: &str, tag: &str, color: &str, base: Option<&str>) -> Value {
        json!({"id": id, "type": "tag.color", "tag": tag, "color": color, "base": base})
    }

    const CONFLICT: Decision = Decision::Final(Final::Conflict);
    const GONE: Decision = Decision::Final(Final::Gone);
    const DENIED: Decision = Decision::Final(Final::Denied);

    fn with_tag() -> (Library, String, String) {
        let (mut library, item, _) = with_item();
        let on = v7(T, 2);
        assert_eq!(
            library.one(tagged(&on, &item, "ice", true, None)),
            applied(2, &on)
        );
        (library, item, on)
    }

    fn cell(value: &str, version: &str) -> Option<(String, String)> {
        Some((value.to_owned(), version.to_owned()))
    }

    #[test]
    fn a_rename_writes_both_cells_under_one_number_with_its_id_as_their_version() {
        let (mut library, item, on) = with_tag();
        let (renamed, back) = (v7(T, 3), v7(T, 4));
        assert_eq!(
            library.one(retagged(&renamed, &item, "ice", "snow", Some(&on), None)),
            applied(3, &renamed)
        );
        assert_eq!(library.seen.head, Number(3));
        assert_eq!(library.held(&item, "tag:ice"), cell("false", &renamed));
        assert_eq!(library.held(&item, "tag:snow"), cell("true", &renamed));
        assert_eq!(
            library.send(&[
                retagged(&back, &item, "snow", "ice", Some(&renamed), Some(&renamed)),
                tagged(&v7(T, 5), &item, "ice", false, Some(&renamed)),
            ]),
            [applied(4, &back), CONFLICT]
        );
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &back));
        assert_eq!(library.held(&item, "tag:snow"), cell("false", &back));
    }

    #[test]
    fn a_rename_is_a_conflict_and_writes_neither_cell_when_one_of_them_fits_no_base() {
        let (mut library, item, on) = with_tag();
        let (put, taken) = (v7(T, 3), v7(T, 4));
        library.send(&[
            tagged(&put, &item, "snow", true, None),
            tagged(&taken, &item, "snow", false, Some(&put)),
        ]);
        for (n, to_base) in [(0, None), (1, Some(put.as_str()))] {
            let command = retagged(&v7(T, 5 + n), &item, "ice", "snow", Some(&on), to_base);
            assert_eq!(library.one(command), CONFLICT, "{to_base:?}");
        }
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &on));
        assert_eq!(library.held(&item, "tag:snow"), cell("false", &taken));

        let (off, again) = (v7(T, 7), v7(T, 8));
        library.send(&[
            tagged(&off, &item, "ice", false, Some(&on)),
            tagged(&again, &item, "ice", true, Some(&off)),
        ]);
        for (n, base, to_base) in [(0, &on, None), (1, &again, Some(on.as_str()))] {
            let command = retagged(&v7(T, 9 + n), &item, "ice", "frost", Some(base), to_base);
            assert_eq!(library.one(command), CONFLICT, "{base} {to_base:?}");
        }
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &again));
        assert_eq!(library.held(&item, "tag:frost"), None);
        assert_eq!(library.seen.head, Number(6));
    }

    #[test]
    fn a_rename_writes_a_cell_that_holds_its_value_so_a_removal_from_before_is_refused() {
        let (mut library, item, on) = with_tag();
        let (also, merged, again) = (v7(T, 3), v7(T, 4), v7(T, 6));
        library.one(tagged(&also, &item, "snow", true, None));
        assert_eq!(
            library.one(retagged(&merged, &item, "ice", "snow", Some(&on), None)),
            applied(4, &merged)
        );
        assert_eq!(library.held(&item, "tag:snow"), cell("true", &merged));
        assert_eq!(
            library.one(tagged(&v7(T, 5), &item, "snow", false, Some(&also))),
            CONFLICT
        );
        assert_eq!(
            library.one(retagged(&again, &item, "ice", "snow", Some(&on), None)),
            applied(5, &again)
        );
        assert_eq!(library.held(&item, "tag:ice"), cell("false", &again));
        assert_eq!(library.held(&item, "tag:snow"), cell("true", &again));
    }

    #[test]
    fn a_rename_does_not_need_the_old_name_on_the_item() {
        let (mut library, item, on) = with_tag();
        let (hers, his, blind, off, late) = (v7(T, 3), v7(T, 4), v7(T, 5), v7(T, 6), v7(T, 7));
        assert_eq!(
            library.send(&[
                retagged(&hers, &item, "ice", "snow", Some(&on), None),
                retagged(&his, &item, "ice", "frost", Some(&on), None),
                retagged(&blind, &item, "hail", "rain", None, None),
                tagged(&off, &item, "rain", false, Some(&blind)),
                retagged(&late, &item, "rain", "mist", Some(&blind), None),
            ]),
            [
                applied(3, &hers),
                applied(4, &his),
                applied(5, &blind),
                applied(6, &off),
                applied(7, &late),
            ]
        );
        for (name, value) in [
            ("tag:ice", "false"),
            ("tag:snow", "true"),
            ("tag:frost", "true"),
            ("tag:hail", "false"),
            ("tag:rain", "false"),
            ("tag:mist", "true"),
        ] {
            let held = library.held(&item, name).map(|(value, _)| value);
            assert_eq!(held.as_deref(), Some(value), "{name}");
        }
    }

    #[test]
    fn a_repeated_rename_gets_its_first_answer_and_its_id_takes_no_other_names() {
        let (mut library, item, on) = with_tag();
        let (renamed, back) = (v7(T, 3), v7(T, 4));
        let first = retagged(&renamed, &item, "ice", "snow", Some(&on), None);
        assert_eq!(library.one(first.clone()), applied(3, &renamed));
        library.one(retagged(
            &back,
            &item,
            "snow",
            "ice",
            Some(&renamed),
            Some(&renamed),
        ));
        assert_eq!(
            library.send(&[
                first.clone(),
                retagged(&renamed, &item, "ice", "snow", None, Some(&back)),
            ]),
            [applied(3, &renamed); 2]
        );
        assert_eq!(library.seen.head, Number(4));
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &back));
        assert_eq!(library.held(&item, "tag:snow"), cell("false", &back));
        for other in [
            retagged(&renamed, &item, "ice", "sleet", Some(&on), None),
            retagged(&renamed, &item, "hail", "snow", Some(&on), None),
            retagged(&renamed, &record(2), "ice", "snow", Some(&on), None),
            tagged(&renamed, &item, "ice", false, Some(&on)),
            recoloured(&renamed, "ice", "snow", "#ff8800", None, None),
        ] {
            assert_eq!(library.one(other), Decision::Unread(Rule::Reused));
        }
        library.account = BOB;
        assert_eq!(library.one(first), Decision::Unread(Rule::Reused));
    }

    #[test]
    fn a_rename_needs_room_for_each_cell_that_it_adds() {
        let (mut library, item, on) = with_tag();
        holding(&mut library, &item, MAX_CELLS_READ - 2);
        assert_eq!(
            library.one(retagged(&v7(T, 9), &item, "hail", "rain", None, None)),
            FULL
        );
        holding(&mut library, &item, MAX_CELLS_READ - 3);
        let (two, none, bin) = (v7(T, 3), v7(T, 6), v7(T, 7));
        assert_eq!(
            library.send(&[
                retagged(&two, &item, "hail", "rain", None, None),
                retagged(&v7(T, 4), &item, "fog", "mist", None, None),
                retagged(&v7(T, 5), &item, "ice", "snow", Some(&on), None),
                retagged(&none, &item, "rain", "hail", Some(&two), Some(&two)),
                binned(&bin, &item, true, None),
                retagged(&v7(T, 8), &item, "ice", "snow", Some(&on), None),
            ]),
            [
                applied(3, &two),
                FULL,
                FULL,
                applied(4, &none),
                applied(5, &bin),
                FULL
            ]
        );
        for never in ["tag:fog", "tag:mist", "tag:snow"] {
            assert_eq!(library.held(&item, never), None, "{never}");
        }
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &on));
    }

    #[test]
    fn a_rename_leaves_the_cell_that_is_kept_for_the_trash() {
        let (mut library, item, on) = with_tag();
        holding(&mut library, &item, MAX_CELLS_READ - 2);
        let (one, bin, two) = (v7(T, 4), v7(T, 5), v7(T, 6));
        assert_eq!(
            library.send(&[
                retagged(&v7(T, 3), &item, "hail", "rain", None, None),
                retagged(&one, &item, "ice", "snow", Some(&on), None),
                binned(&bin, &item, true, None),
            ]),
            [FULL, applied(3, &one), applied(4, &bin)]
        );
        holding(&mut library, &item, MAX_CELLS_READ - 2);
        assert_eq!(
            library.send(&[
                retagged(&two, &item, "hail", "rain", None, None),
                retagged(&v7(T, 7), &item, "fog", "mist", None, None),
            ]),
            [applied(5, &two), FULL]
        );
    }

    #[test]
    fn a_rename_that_builds_on_an_early_command_is_early_too() {
        let (mut library, item, on) = with_tag();
        let (early, born, tint) = (v7(T + 2 * DAY, 3), v7(T + 2 * DAY, 6), v7(T + 2 * DAY, 8));
        let (back, other, inside, moved) = (v7(T, 4), v7(T, 5), v7(T, 7), v7(T, 9));
        let new = record(2);
        let commands = [
            retagged(&early, &item, "ice", "snow", Some(&on), None),
            retagged(&back, &item, "snow", "ice", Some(&early), Some(&early)),
            retagged(&other, &item, "hail", "snow", None, Some(&early)),
            create(&born, "item", &new, None, json!({})),
            retagged(&inside, &new, "ice", "snow", None, None),
            painted(&tint, "ice", "#ff8800", None),
            recoloured(&moved, "ice", "snow", "#ff8800", Some(&tint), None),
        ];
        assert_eq!(library.send(&commands), [Decision::Early; 7]);
        let digest = library.digest(&[&item]);
        assert_eq!(
            library.send(&[commands[0].clone(), purge(&v7(T, 10), &item, &digest)]),
            [Decision::Early; 2]
        );
        assert_eq!(library.seen.head, Number(2));
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &on));
        library.now = T + 2 * DAY;
        assert_eq!(
            library.send(&commands),
            [
                applied(3, &early),
                applied(4, &back),
                CONFLICT,
                applied(5, &born),
                applied(6, &inside),
                applied(7, &tint),
                applied(8, &moved),
            ]
        );
    }

    #[test]
    fn a_command_that_breaks_a_rule_of_its_form_is_early_when_it_builds_on_an_early_command() {
        let (mut library, item, on) = with_tag();
        let (early, born) = (v7(T + 2 * DAY, 3), v7(T + 2 * DAY, 4));
        let new = record(2);
        let id = |n: u16| v7(T, 10 + n);
        let mut no_item = retagged(&id(5), &item, "ice", "snow", Some(&early), None);
        no_item["item"] = json!("one");
        let mut no_base = retagged(&id(6), &item, "ice", "snow", None, Some(&early));
        no_base["base"] = json!("yesterday");
        let unknown = json!({"id": id(8), "type": "item.set", "item": new, "field": "colour", "value": "red", "base": null});
        let commands = [
            retagged(&early, &item, "ice", "snow", Some(&on), None),
            create(&born, "item", &new, None, json!({})),
            retagged(&id(0), &item, "ice", "ice", Some(&on), Some(&early)),
            retagged(&id(1), &item, "snow", "", Some(&early), None),
            retagged(&id(2), &new, "ice", "ice", None, None),
            recoloured(&id(3), "ice", "snow", "red", None, Some(&early)),
            recoloured(&id(4), "ice", "ice", "#ff8800", Some(&early), None),
            no_item,
            no_base,
            tagged(&id(7), &item, "", true, Some(&early)),
            unknown,
            purge(&id(9), &new, "abc"),
        ];
        assert_eq!(library.send(&commands), [Decision::Early; 12]);
        assert_eq!(library.seen.fresh.len(), 2);
        assert_eq!(library.seen.head, Number(2));

        let alone = [
            retagged(&id(20), &item, "ice", "ice", Some(&on), None),
            recoloured(&id(21), "ice", "snow", "red", None, None),
            purge(&id(22), &item, "abc"),
        ];
        let field = Decision::Final(Final::Invalid(Rule::Field));
        let value = Decision::Final(Final::Invalid(Rule::Value));
        let base = Decision::Final(Final::Invalid(Rule::Base));
        let mut request = commands[..2].to_vec();
        request.extend(alone);
        assert_eq!(
            library.send(&request),
            [Decision::Early, Decision::Early, field, value, base]
        );

        library.now = T + 2 * DAY;
        assert_eq!(
            library.send(&commands),
            [
                applied(3, &early),
                applied(4, &born),
                field,
                field,
                field,
                value,
                field,
                Decision::Final(Final::Invalid(Rule::Record)),
                base,
                field,
                field,
                base,
            ]
        );
    }

    #[test]
    fn a_rename_takes_an_item_that_lives_and_an_account_that_may_write() {
        let (mut library, item, on) = with_tag();
        let note = record(2);
        library.one(create(&v7(T, 3), "note", &note, None, json!({})));
        assert_eq!(
            library.send(&[
                retagged(&v7(T, 4), &record(9), "ice", "snow", None, None),
                retagged(&v7(T, 5), &note, "ice", "snow", None, None),
                retagged(&v7(T, 6), LIBRARY, "ice", "snow", None, None),
            ]),
            [GONE, Decision::Final(Final::Invalid(Rule::Kind)), GONE]
        );
        library.may_write = false;
        let refused = retagged(&v7(T, 7), &item, "ice", "snow", Some(&on), None);
        assert_eq!(library.one(refused.clone()), DENIED);
        assert_eq!(
            library.one(recoloured(&v7(T, 8), "ice", "snow", "#ff8800", None, None)),
            DENIED
        );
        library.may_write = true;
        assert_eq!(library.one(refused), DENIED);
        assert_eq!(library.held(&item, "tag:ice"), cell("true", &on));
        library.may_file = false;
        let renamed = v7(T, 9);
        assert_eq!(
            library.one(retagged(&renamed, &item, "ice", "snow", Some(&on), None)),
            applied(4, &renamed)
        );
        let digest = library.digest(&[&item]);
        library.one(purge(&v7(T, 10), &item, &digest));
        assert_eq!(
            library.one(retagged(
                &v7(T, 11),
                &item,
                "snow",
                "ice",
                Some(&renamed),
                Some(&renamed)
            )),
            GONE
        );
    }

    #[test]
    fn a_colour_moves_to_another_name_whole_or_not_at_all() {
        let mut library = Library::new();
        holding(&mut library, LIBRARY, MAX_CELLS_READ + 1);
        let (red, moved) = (v7(T, 1), v7(T, 2));
        library.one(painted(&red, "ice", "#ff0000", None));
        assert_eq!(
            library.one(recoloured(
                &moved,
                "ice",
                "snow",
                "#ff0000",
                Some(&red),
                None
            )),
            applied(2, &moved)
        );
        assert_eq!(library.held(LIBRARY, "color:ice"), cell("null", &moved));
        assert_eq!(
            library.held(LIBRARY, "color:snow"),
            cell(r##""#ff0000""##, &moved)
        );

        let blue = v7(T, 3);
        library.one(painted(&blue, "hail", "#0000ff", None));
        assert_eq!(
            library.one(recoloured(
                &v7(T, 4),
                "snow",
                "hail",
                "#ff0000",
                Some(&moved),
                None
            )),
            CONFLICT
        );
        assert_eq!(
            library.held(LIBRARY, "color:snow"),
            cell(r##""#ff0000""##, &moved)
        );
        assert_eq!(
            library.held(LIBRARY, "color:hail"),
            cell(r##""#0000ff""##, &blue)
        );
        assert_eq!(library.seen.head, Number(3));

        let over = v7(T, 9);
        let onto = |id: &str, to_base: &str| {
            recoloured(id, "snow", "hail", "#ff0000", Some(&moved), Some(to_base))
        };
        assert_eq!(library.one(onto(&v7(T, 10), &red)), CONFLICT);
        assert_eq!(library.one(onto(&over, &blue)), applied(4, &over));
        assert_eq!(library.held(LIBRARY, "color:snow"), cell("null", &over));
        assert_eq!(
            library.held(LIBRARY, "color:hail"),
            cell(r##""#ff0000""##, &over)
        );

        let (same, joined, bare) = (v7(T, 5), v7(T, 6), v7(T, 8));
        library.one(painted(&same, "rain", "#ff0000", None));
        assert_eq!(
            library.one(recoloured(
                &joined,
                "hail",
                "rain",
                "#ff0000",
                Some(&over),
                None
            )),
            applied(6, &joined)
        );
        assert_eq!(
            library.one(painted(&v7(T, 7), "rain", "#0000ff", Some(&same))),
            CONFLICT
        );
        assert_eq!(library.held(LIBRARY, "color:hail"), cell("null", &joined));
        assert_eq!(
            library.one(recoloured(&bare, "fog", "mist", "#00ff00", None, None)),
            applied(7, &bare)
        );
        assert_eq!(library.held(LIBRARY, "color:fog"), cell("null", &bare));
    }

    fn sha(letter: char) -> Digest {
        Digest::parse(&letter.to_string().repeat(64)).unwrap()
    }

    fn upload(n: u8) -> UploadId {
        UploadId::parse(&format!("00000000-0000-4000-8000-0000000000{n:02x}")).unwrap()
    }

    fn file(id: &str, attachment: &str, letter: char, size: u64, base: Option<&str>) -> Value {
        json!({"id": id, "type": "attachment.set_file", "attachment": attachment,
            "sha256": letter.to_string().repeat(64), "size": size, "filename": "a.pdf",
            "content_type": "application/pdf", "base": base})
    }

    fn with_attachments() -> (Library, String, String) {
        let mut library = Library::new();
        let (first, second) = (record(5), record(6));
        library.send(&[
            create(&v7(T, 1), "attachment", &first, None, json!({})),
            create(&v7(T, 2), "attachment", &second, None, json!({})),
        ]);
        (library, first, second)
    }

    fn ready(library: &mut Library, letter: char, n: u8, size: u64) {
        let waiting = library.seen.shelf.ready.entry(sha(letter)).or_default();
        waiting.push(Ready {
            upload: upload(n),
            size,
        });
    }

    #[test]
    fn a_file_is_attached_from_a_finished_upload_and_uses_it_up() {
        let (mut library, first, second) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        let (one, two, three) = (v7(T, 3), v7(T, 4), v7(T, 5));
        assert_eq!(
            library.send(&[
                file(&one, &first, 'a', 3, None),
                file(&two, &second, 'a', 3, None),
                file(&three, &second, 'b', 3, Some(&two)),
            ]),
            [
                applied(3, &one),
                applied(4, &two),
                Decision::Final(Final::FileMissing)
            ]
        );
        assert_eq!(library.seen.used, [upload(1)]);
        assert_eq!(library.seen.filed.len(), 2);
        assert_eq!(
            library.seen.filed[&RecordId::parse(&second).unwrap()].digest,
            sha('a')
        );
        assert!(library.seen.retired.is_empty());
        assert_eq!(library.version(&second, "file"), Some(two));
    }

    #[test]
    fn a_file_that_a_row_elsewhere_names_is_attached_without_an_upload() {
        let (mut library, first, _) = with_attachments();
        library.seen.shelf.elsewhere.insert(sha('a'), 3);
        ready(&mut library, 'a', 1, 3);
        let one = v7(T, 3);
        assert_eq!(
            library.one(file(&one, &first, 'a', 3, None)),
            applied(3, &one)
        );
        assert!(library.seen.used.is_empty());
        assert_eq!(
            library.one(file(&v7(T, 4), &first, 'a', 4, Some(&one))),
            Decision::Final(Final::Invalid(Rule::Value))
        );
    }

    #[test]
    fn the_second_of_two_files_for_one_attachment_is_a_conflict_and_keeps_its_upload() {
        let (mut library, first, _) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        ready(&mut library, 'b', 2, 3);
        let one = v7(T, 3);
        assert_eq!(
            library.one(file(&one, &first, 'a', 3, None)),
            applied(3, &one)
        );
        assert_eq!(
            library.one(file(&v7(T, 4), &first, 'b', 3, None)),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(library.seen.used, [upload(1)]);
        assert_eq!(
            library.one(file(&v7(T, 5), &first, 'a', 3, None)),
            applied(3, &one)
        );
        assert_eq!(library.seen.head, Number(3));
    }

    #[test]
    fn an_upload_of_another_size_is_invalid_and_stays() {
        let (mut library, first, _) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        assert_eq!(
            library.one(file(&v7(T, 3), &first, 'a', 4, None)),
            Decision::Final(Final::Invalid(Rule::Value))
        );
        assert!(library.seen.used.is_empty());
    }

    #[test]
    fn a_credential_that_may_not_change_files_is_denied_for_a_file_only() {
        let (mut library, first, _) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        library.may_file = false;
        assert_eq!(
            library.one(file(&v7(T, 3), &first, 'a', 3, None)),
            Decision::Final(Final::Denied)
        );
        let named = v7(T, 4);
        let title = json!({"id": named, "type": "attachment.set", "attachment": first,
            "field": "title", "value": "t", "base": null});
        assert_eq!(library.one(title), applied(3, &named));
        assert!(library.seen.used.is_empty());
    }

    #[test]
    fn another_file_and_a_purge_retire_the_key_of_the_row() {
        let (mut library, first, _) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        ready(&mut library, 'b', 2, 3);
        let (one, two, gone) = (v7(T, 3), v7(T, 4), v7(T, 5));
        library.one(file(&one, &first, 'a', 3, None));
        assert_eq!(
            library.one(file(&two, &first, 'b', 3, Some(&one))),
            applied(4, &two)
        );
        assert_eq!(library.seen.retired, [sha('a')]);
        let digest = library.digest(&[&first]);
        assert_eq!(
            library.one(purge(&gone, &first, &digest)),
            applied(5, &gone)
        );
        assert_eq!(library.seen.retired, [sha('a'), sha('b')]);
        assert_eq!(library.seen.unfiled, [RecordId::parse(&first).unwrap()]);
        assert!(library.seen.filed.is_empty());
        assert_eq!(library.seen.used, [upload(1), upload(2)]);
    }

    #[test]
    fn a_row_marked_missing_makes_nothing_present_and_its_own_command_heals_it() {
        let (mut library, first, second) = with_attachments();
        ready(&mut library, 'a', 1, 3);
        let one = v7(T, 3);
        library.one(file(&one, &first, 'a', 3, None));
        let lost = RecordId::parse(&first).unwrap();
        library.seen.shelf.own.get_mut(&lost).unwrap().missing = true;
        assert_eq!(
            library.one(file(&v7(T, 4), &second, 'a', 3, None)),
            Decision::Final(Final::FileMissing)
        );
        assert_eq!(
            library.one(file(&v7(T, 5), &first, 'a', 3, None)),
            Decision::Final(Final::Conflict)
        );
        assert_eq!(
            library.one(file(&v7(T, 6), &first, 'a', 3, Some(&one))),
            Decision::Final(Final::FileMissing)
        );
        ready(&mut library, 'a', 2, 3);
        let again = v7(T, 7);
        assert_eq!(
            library.one(file(&again, &first, 'a', 3, Some(&one))),
            applied(4, &again)
        );
        assert!(!library.seen.shelf.own[&lost].missing);
        assert!(library.seen.retired.is_empty());
    }
}

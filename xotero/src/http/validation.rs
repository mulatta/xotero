use crate::domain::LibraryId;

pub(crate) fn path_library_id(path: &str) -> Option<Option<LibraryId>> {
    let rest = path.strip_prefix("/v1/libraries/")?;
    let id = rest.split_once('/').map_or(rest, |(id, _)| id);
    Some(LibraryId::parse(id))
}

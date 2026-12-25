use crate::domain::LibraryId;

pub(crate) fn path_library_id(path: &str) -> Option<Option<LibraryId>> {
    let rest = path.strip_prefix("/v1/libraries/")?;
    let id = rest.split_once('/').map_or(rest, |(id, _)| id);
    Some(LibraryId::parse(id))
}

#[cfg(test)]
mod tests {
    use super::path_library_id;
    use crate::domain::LibraryId;

    #[test]
    fn a_library_path_names_its_library_and_no_other_path_does() {
        let id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        let library = LibraryId::parse(id);
        assert!(library.is_some());
        for path in [
            format!("/v1/libraries/{id}"),
            format!("/v1/libraries/{id}/commands"),
        ] {
            assert_eq!(path_library_id(&path), Some(library), "{path}");
        }
        for path in ["/v1/libraries/303/commands", "/v1/libraries/"] {
            assert_eq!(path_library_id(path), Some(None), "{path}");
        }
        for path in ["/v1/libraries", "/v1/groups/303", "/users/303/items"] {
            assert_eq!(path_library_id(path), None, "{path}");
        }
    }
}

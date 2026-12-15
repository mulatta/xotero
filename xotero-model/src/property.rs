use crate::item_type::Field;

named! {
    pub enum Structural {
        Key = "key",
        Version = "version",
        ParentItem = "parentItem",
        ItemType = "itemType",
        Tags = "tags",
        Collections = "collections",
        Relations = "relations",
        Creators = "creators",
        Note = "note",
        Deleted = "deleted",
        InPublications = "inPublications",
        LinkMode = "linkMode",
        ContentType = "contentType",
        Charset = "charset",
        Filename = "filename",
        Md5 = "md5",
        Mtime = "mtime",
        Path = "path",
        LastRead = "lastRead",
        AnnotationType = "annotationType",
        AnnotationAuthorName = "annotationAuthorName",
        AnnotationText = "annotationText",
        AnnotationComment = "annotationComment",
        AnnotationColor = "annotationColor",
        AnnotationPageLabel = "annotationPageLabel",
        AnnotationSortIndex = "annotationSortIndex",
        AnnotationPosition = "annotationPosition",
        AccessDate = "accessDate",
        DateAdded = "dateAdded",
        DateModified = "dateModified",
    }
}

named! {
    pub enum LinkMode {
        ImportedFile = "imported_file",
        ImportedUrl = "imported_url",
        LinkedFile = "linked_file",
        LinkedUrl = "linked_url",
        EmbeddedImage = "embedded_image",
    }
}

impl LinkMode {
    pub fn from_name_ignoring_case(name: &str) -> Option<Self> {
        Self::ALL
            .iter()
            .copied()
            .find(|mode| mode.name().eq_ignore_ascii_case(name))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Property {
    Structural(Structural),
    Field(Field),
    Unknown,
}

impl Property {
    /// The dataserver's item property switch tries its cases before the schema fields.
    pub fn of(name: &str) -> Self {
        Structural::from_name(name)
            .map(Self::Structural)
            .or_else(|| Field::from_name(name).map(Self::Field))
            .unwrap_or(Self::Unknown)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structural_names_are_distinct() {
        let names: std::collections::HashSet<_> =
            Structural::ALL.iter().map(|p| p.name()).collect();
        assert_eq!(names.len(), Structural::ALL.len());
    }

    #[test]
    fn properties_classify_like_the_dataserver_switch() {
        for (name, expected) in [
            ("key", Property::Structural(Structural::Key)),
            ("parentItem", Property::Structural(Structural::ParentItem)),
            ("lastRead", Property::Structural(Structural::LastRead)),
            (
                "annotationAuthorName",
                Property::Structural(Structural::AnnotationAuthorName),
            ),
            ("accessDate", Property::Structural(Structural::AccessDate)),
            (
                "dateModified",
                Property::Structural(Structural::DateModified),
            ),
        ] {
            assert_eq!(Property::of(name), expected, "{name}");
        }
        for name in ["title", "DOI", "caseName", "authority"] {
            assert!(
                matches!(Property::of(name), Property::Field(field) if field.name() == name),
                "{name}"
            );
        }
        for name in [
            "",
            "Title",
            "itemKey",
            "itemVersion",
            "attachments",
            "notes",
            "parentCollection",
            "bogus",
        ] {
            assert_eq!(Property::of(name), Property::Unknown, "{name:?}");
        }
    }

    #[test]
    fn link_modes_follow_the_dataserver_table() {
        assert_eq!(
            LinkMode::ALL.iter().map(|m| m.name()).collect::<Vec<_>>(),
            [
                "imported_file",
                "imported_url",
                "linked_file",
                "linked_url",
                "embedded_image"
            ]
        );
        assert_eq!(LinkMode::from_name("linked_url"), Some(LinkMode::LinkedUrl));
        assert_eq!(LinkMode::from_name("Linked_URL"), None);
        assert_eq!(
            LinkMode::from_name_ignoring_case("Linked_URL"),
            Some(LinkMode::LinkedUrl)
        );
        for name in ["", "linked url", "linkedUrl", "website", "0"] {
            assert_eq!(LinkMode::from_name_ignoring_case(name), None, "{name:?}");
        }
    }
}

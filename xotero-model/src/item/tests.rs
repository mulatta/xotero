use serde_json::json;

use super::*;
use crate::validation::{Departure, RejectionClass};

const SELF: &str = "ITEMKEY2";
const NOW: &str = "2024-05-06T07:08:09Z";

#[derive(Clone, Copy)]
enum Mode {
    New,
    Patch,
    Put,
}

fn book() -> Value {
    json!({
        "itemType": "book", "title": "Stored",
        "creators": [{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}],
        "tags": [], "collections": [], "relations": {}
    })
}

fn child_note() -> Value {
    json!({"itemType": "note", "parentItem": "PARENT22", "note": "Stored"})
}

fn pdf() -> Value {
    json!({"itemType": "attachment", "linkMode": "imported_file", "contentType": "application/pdf"})
}

fn link() -> Value {
    json!({"itemType": "attachment", "linkMode": "linked_url", "url": "https://example.test/"})
}

fn image() -> Value {
    json!({
        "itemType": "attachment", "linkMode": "embedded_image",
        "parentItem": "PARENT22", "contentType": "image/png"
    })
}

fn annotation(kind: &str) -> Value {
    json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationType": kind})
}

fn attempt(
    library: LibraryType,
    mode: Mode,
    stored: Option<&Value>,
    body: &Value,
) -> Result<ItemChange, Rejection> {
    let stored = match mode {
        Mode::New => None,
        Mode::Patch | Mode::Put => stored,
    };
    let mut fields = body.as_object().expect("a body object").clone();
    let keyed = fields.shift_remove("key").is_some();
    let change = ItemChange::parse(
        fields,
        Context {
            library,
            key: ObjectKey::parse(SELF),
            keyed,
            stored,
            replace: matches!(mode, Mode::Put),
            now: NOW,
        },
    )?;
    let saving = change.saving.clone();
    match saving.annotation_refusal().or_else(|| saving.tag_refusal()) {
        Some(rejection) => Err(rejection),
        None => Ok(change),
    }
}

struct Refused {
    library: LibraryType,
    mode: Mode,
    stored: Option<Value>,
    body: Value,
    class: RejectionClass,
    message: String,
}

fn refused(mode: Mode, stored: Option<Value>, body: Value, message: &str) -> Refused {
    Refused {
        library: LibraryType::User,
        mode,
        stored,
        body,
        class: RejectionClass::InvalidInput,
        message: message.into(),
    }
}

fn new(body: Value, message: &str) -> Refused {
    refused(Mode::New, None, body, message)
}

fn in_group(case: Refused) -> Refused {
    Refused {
        library: LibraryType::Group,
        ..case
    }
}

fn too_long(case: Refused) -> Refused {
    Refused {
        class: RejectionClass::TooLong,
        ..case
    }
}

#[test]
fn writes_the_dataserver_rejects_answer_its_class_and_text() {
    use Mode::{Patch, Put};
    let long_label = "x".repeat(51);
    let long_position = "x".repeat(65_536);
    let wide = "é".repeat(32_768);
    let excerpt = "é".repeat(50);
    let cases = [
        new(
            json!({"title": "Missing"}),
            "'itemType' property not provided",
        ),
        new(json!({"itemType": 7}), "'itemType' must be a string"),
        new(
            json!({"itemType": "website"}),
            "'website' is not a valid itemType",
        ),
        new(
            json!({"itemType": "attachment"}),
            "'linkMode' property not provided",
        ),
        new(
            json!({"itemType": "attachment", "linkMode": "web"}),
            "'web' is not a valid linkMode",
        ),
        new(
            json!({"itemType": "book", "futureField": {"nested": [3]}}),
            "Invalid property 'futureField'",
        ),
        new(
            json!({"itemType": "book", "itemKey": "ABCD2345"}),
            "Invalid property 'itemKey'",
        ),
        new(
            json!({"itemType": "book", "parentCollection": false}),
            "Invalid property 'parentCollection'",
        ),
        new(
            json!({"itemType": "book", "notes": []}),
            "'notes' property is no longer supported",
        ),
        new(
            json!({"itemType": "book", "title": ["Split"]}),
            "Unexpected array for property 'title'",
        ),
        new(
            json!({"itemType": "book", "caseName": "Roe"}),
            "'caseName' is not a valid field for type 'book'",
        ),
        new(
            json!({"itemType": "book", "reporter": 3}),
            "'reporter' is not a valid field for type 'book'",
        ),
        new(
            json!({"itemType": "note", "accessDate": "2020-01-02"}),
            "'accessDate' is not a valid field for type 'note'",
        ),
        refused(
            Put,
            Some(book()),
            json!({"itemType": "book", "relations": {}, "collections": []}),
            "'tags' property not provided",
        ),
        refused(
            Put,
            Some(book()),
            json!({"itemType": "book", "tags": [], "collections": []}),
            "'relations' property not provided",
        ),
        refused(
            Put,
            Some(book()),
            json!({"itemType": "book", "tags": [], "relations": {}}),
            "'collections' property not provided",
        ),
        refused(
            Put,
            Some(book()),
            json!({"itemType": "book", "tags": null, "relations": {}, "collections": []}),
            "'tags' property not provided",
        ),
        refused(
            Put,
            Some(child_note()),
            json!({"itemType": "note", "parentItem": "PARENT22", "tags": []}),
            "'relations' property not provided",
        ),
        refused(
            Put,
            Some(child_note()),
            json!({"itemType": "note", "tags": [], "relations": {}}),
            "'collections' property not provided",
        ),
        new(
            json!({"itemType": "note", "parentItem": "parent22"}),
            "'parentItem' must be a valid item key or false",
        ),
        new(
            json!({"itemType": "note", "parentItem": null}),
            "'parentItem' must be a valid item key or false",
        ),
        new(
            json!({"itemType": "note", "parentItem": 12345678}),
            "'parentItem' must be a valid item key or false",
        ),
        new(
            json!({"key": SELF, "itemType": "note", "parentItem": SELF}),
            "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity \
             from the Advanced → Files and Folders pane of the Zotero preferences.",
        ),
        new(
            json!({"itemType": "book", "parentItem": "PARENT22"}),
            "Child item must be note, attachment, or annotation",
        ),
        refused(
            Patch,
            Some(child_note()),
            json!({"itemType": "report"}),
            "Cannot change item type from 'note' to 'report'",
        ),
        new(
            json!({"itemType": "book", "tags": "reading"}),
            "'tags' property must be an array",
        ),
        new(
            json!({"itemType": "book", "tags": ["reading"]}),
            "Tag must be an object",
        ),
        new(
            json!({"itemType": "book", "tags": [{"tag": ["reading"]}]}),
            "Invalid tag name",
        ),
        new(
            json!({"itemType": "book", "tags": [{"tag": null}]}),
            "Invalid tag name",
        ),
        new(
            json!({"itemType": "book", "tags": [{"tag": "reading", "type": "manual"}]}),
            "Invalid tag type 'manual'",
        ),
        new(
            json!({"itemType": "book", "tags": [{"tag": "reading", "colour": "red"}]}),
            "Invalid tag property 'colour'",
        ),
        new(
            json!({"itemType": "book", "tags": [{}]}),
            "Tag object is empty",
        ),
        new(
            json!({"itemType": "book", "collections": "CLCT2222"}),
            "'collections' property must be an array",
        ),
        new(
            json!({"itemType": "book", "collections": ["coll2222"]}),
            "'coll2222' is not a valid collection key",
        ),
        new(
            json!({"itemType": "note", "parentItem": "PARENT22", "collections": ["CLCT2222"]}),
            "Child items cannot be assigned to collections",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"collections": ["CLCT2222"]}),
            "Annotation must have a parent item",
        ),
        new(
            json!({"itemType": "book", "relations": "owl:sameAs"}),
            "'relations' property must be an object",
        ),
        new(
            json!({"itemType": "book", "relations": ["owl:sameAs"]}),
            "'relations' property must be an object",
        ),
        new(
            json!({"itemType": "book", "relations": {"dc:isPartOf": "http://zotero.org/users/1/items/ABCD2345"}}),
            "Unsupported predicate 'dc:isPartOf'",
        ),
        new(
            json!({"itemType": "book", "relations": {"dc:relation": "https://example.test/related"}}),
            "'relations' values currently must be Zotero item URIs",
        ),
        new(
            json!({"itemType": "book", "relations": {"owl:sameAs": ["http://zotero.org/groups/2/items/ABCD2345", "urn:isbn:1"]}}),
            "'relations' values currently must be Zotero item URIs",
        ),
        new(
            json!({"itemType": "book", "creators": {"creatorType": "author"}}),
            "'creators' property must be an array",
        ),
        new(
            json!({"itemType": "book", "creators": [{"name": "Anonymous"}]}),
            "creator object must contain 'creatorType'",
        ),
        new(
            json!({"itemType": "book", "creators": [
                {"creatorType": "author", "firstName": " ", "lastName": ""},
                {"creatorType": "editor", "name": "Board"}
            ]}),
            "creator object must contain 'firstName'/'lastName' or 'name'",
        ),
        refused(
            Patch,
            Some(book()),
            json!({"creators": [{"creatorType": "author", "name": ""}]}),
            "creator object must contain 'firstName'/'lastName' or 'name'",
        ),
        new(
            json!({"itemType": "book", "creators": [{"creatorType": "boss", "name": "Board"}]}),
            "'boss' is not a valid creator type",
        ),
        new(
            json!({"itemType": "book", "creators": [{"creatorType": "director", "name": "Board"}]}),
            "'director' is not a valid creator type for item type 'book'",
        ),
        new(
            json!({"itemType": "book", "creators": [{"creatorType": "author", "lastName": "Gone"}]}),
            "'firstName' creator field must be set if 'lastName' is set",
        ),
        new(
            json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": "Ada"}]}),
            "'lastName' creator field must be set if 'firstName' is set",
        ),
        new(
            json!({"itemType": "book", "creators": [
                {"creatorType": "author", "firstName": "Ada", "lastName": "L", "name": "AL"}
            ]}),
            "'firstName' and 'name' creator fields are mutually exclusive",
        ),
        new(
            json!({"itemType": "book", "creators": [
                {"creatorType": "author", "name": "AL", "lastName": "L"}
            ]}),
            "'lastName' and 'name' creator fields are mutually exclusive",
        ),
        new(
            json!({"itemType": "book", "creators": [
                {"creatorType": "author", "name": "AL", "fieldMode": 1}
            ]}),
            "Invalid creator property 'fieldMode'",
        ),
        new(
            json!({"itemType": "book", "note": "Margin"}),
            "'note' property is valid only for note and attachment items",
        ),
        refused(
            Patch,
            Some(image()),
            json!({"note": "Caption"}),
            "'note' property is not valid for embedded images",
        ),
        in_group(new(
            json!({"itemType": "book", "inPublications": true}),
            "Group items cannot be added to My Publications",
        )),
        new(
            json!({"itemType": "note", "inPublications": 1}),
            "Top-level notes and attachments cannot be added to My Publications",
        ),
        new(
            json!({
                "itemType": "attachment", "linkMode": "linked_file",
                "parentItem": "PARENT22", "inPublications": true
            }),
            "Linked-file attachments cannot be added to My Publications",
        ),
        refused(
            Patch,
            Some(pdf()),
            json!({"linkMode": "linked_url"}),
            "Cannot change attachment linkMode",
        ),
        refused(
            Patch,
            Some(link()),
            json!({"itemType": "book"}),
            "Cannot change item type from 'attachment' to 'book'",
        ),
        refused(
            Patch,
            Some(book()),
            json!({"itemType": "note"}),
            "Cannot change item type from 'book' to 'note'",
        ),
        new(
            json!({"itemType": "book", "contentType": "text/plain"}),
            "'contentType' is valid only for attachment items",
        ),
        new(
            json!({"itemType": "attachment", "linkMode": "linked_url", "filename": "a.pdf"}),
            "'filename' is valid only for imported and embedded-image attachments",
        ),
        refused(
            Patch,
            Some(pdf()),
            json!({"path": "/tmp/a.pdf"}),
            "'path' is valid only for linked file attachment items",
        ),
        refused(
            Patch,
            Some(image()),
            json!({"charset": "utf-8"}),
            "'charset' is not valid for embedded images",
        ),
        refused(
            Patch,
            Some(pdf()),
            json!({"md5": "D41D8CD98F00B204E9800998ECF8427E"}),
            "'D41D8CD98F00B204E9800998ECF8427E' is not a valid MD5 hash",
        ),
        new(
            json!({"itemType": "book", "lastRead": 7}),
            "'lastRead' is valid only for attachment items",
        ),
        in_group(refused(
            Patch,
            Some(pdf()),
            json!({"lastRead": 7}),
            "'lastRead' is valid only for user library items",
        )),
        refused(
            Patch,
            Some(pdf()),
            json!({"lastRead": "7"}),
            "'lastRead' must be a Unix timestamp integer",
        ),
        refused(
            Patch,
            Some(pdf()),
            json!({"lastRead": 7.5}),
            "'lastRead' must be a Unix timestamp integer",
        ),
        new(
            json!({"itemType": "book", "annotationComment": "Aside"}),
            "'annotationComment' is valid only for annotation items",
        ),
        refused(
            Patch,
            Some(annotation("ink")),
            json!({"annotationText": "Quoted"}),
            "'annotationText' can only be set for highlight and underline annotations",
        ),
        new(
            json!({
                "itemType": "annotation", "parentItem": "PARENT22",
                "annotationType": "image", "annotationText": "Quoted"
            }),
            "'annotationText' can only be set for highlight and underline annotations",
        ),
        new(
            json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationType": "circle"}),
            "annotationType must be 'highlight', 'note', 'image', 'text', or 'ink'",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"annotationType": "ink"}),
            "Cannot change existing annotationType for item ITEMKEY2",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"annotationColor": "#FFD400"}),
            "annotationColor must be a hex color (e.g., '#FF0000')",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"annotationComment": 5}),
            "annotationComment must be a string",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"annotationPageLabel": long_label}),
            "Annotation page label is too long for attachment PARENT22",
        ),
        refused(
            Patch,
            Some(annotation("highlight")),
            json!({"annotationPosition": long_position}),
            "Annotation position is too long for attachment PARENT22",
        ),
        new(
            json!({"itemType": "book", "accessDate": "yesterday"}),
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
             or 'CURRENT_TIMESTAMP' (yesterday)",
        ),
        new(
            json!({"itemType": "book", "dateAdded": "2020-02-30 00:00:00"}),
            "'dateAdded' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format \
             (2020-02-30 00:00:00)",
        ),
        too_long(new(
            json!({"itemType": "book", "title": wide.clone()}),
            &format!("Title field value '{excerpt}…' too long"),
        )),
        too_long(refused(
            Patch,
            Some(book()),
            json!({"title": wide}),
            &format!("Title field value '{excerpt}...' too long"),
        )),
        too_long(new(
            json!({"itemType": "note", "note": format!("<p>Long</p>{}", "a".repeat(500_000))}),
            &format!("Note 'Long{}...' too long", "a".repeat(75)),
        )),
        too_long(new(
            json!({"itemType": "book", "tags": [{"tag": "t".repeat(256)}]}),
            &format!("Tag '{}…' too long", "t".repeat(50)),
        )),
        too_long(new(
            json!({"itemType": "book", "creators": [{"creatorType": "author", "name": "n".repeat(256)}]}),
            &format!(
                "The creator name ‘{}……’ is too long to sync. Shorten the name and sync \
                 again.\n\nIf you receive this message repeatedly for items saved from a \
                 particular site, you can report this issue in the Zotero Forums.",
                "n".repeat(50)
            ),
        )),
        too_long(new(
            json!({"itemType": "book", "tags": [{"tag": format!("{}\u{20}", "t".repeat(256))}]}),
            &format!("Tag '{}…' too long", "t".repeat(50)),
        )),
        in_group(new(
            json!({
                "itemType": "attachment", "linkMode": "linked_file",
                "parentItem": "PARENT22", "path": "attachments:a.txt"
            }),
            "Linked files can only be added to user libraries",
        )),
        in_group(new(
            json!({"itemType": "attachment", "linkMode": "linked_file", "contentType": "text/plain"}),
            "Linked files can only be added to user libraries",
        )),
        new(
            json!({"itemType": "book", "tags": [{"tag": "t".repeat(256)}], "caseName": "x"}),
            "'caseName' is not a valid field for type 'book'",
        ),
        new(
            json!({"itemType": "book", "accessDate": "2020-01-02\n\n"}),
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
             or 'CURRENT_TIMESTAMP' (2020-01-02\n\n)",
        ),
        new(
            json!({"itemType": "book", "accessDate": "2020-01-02\n 03:04:05"}),
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format \
             or 'CURRENT_TIMESTAMP' (2020-01-02\n 03:04:05)",
        ),
        new(
            json!({"itemType": "book", "dateAdded": "2020-01-02T03:04:05Z\n"}),
            "'dateAdded' must be in ISO 8601 or UTC 'YYYY-MM-DD hh:mm:ss' format \
             (2020-01-02T03:04:05Z\n)",
        ),
        too_long(new(
            json!({"itemType": "note", "note": "x".repeat(500_001), "title": "x"}),
            &format!("Note '{}...' too long", "x".repeat(79)),
        )),
    ];
    let directory_paths = [
        "dir/a.pdf",
        "D:/Foo/Bar/test.pdf",
        "C:\\Users\\matth\\test.pdf",
        "\\\\server\\share\\test.pdf",
        "\\\\?\\C:\\Users\\x\\test.pdf",
    ]
    .map(|filename| {
        new(
            json!({"itemType": "attachment", "linkMode": "imported_file", "filename": filename}),
            &format!("Stored-file filename '{filename}' cannot contain a directory path"),
        )
    });
    let mut wrong = Vec::new();
    for case in cases.into_iter().chain(directory_paths) {
        let outcome = attempt(case.library, case.mode, case.stored.as_ref(), &case.body);
        let summary = match outcome {
            Ok(_) => "accepted".to_string(),
            Err(rejection) => {
                let class = rejection.class();
                let departure = rejection.departure();
                let message = rejection.message();
                if class == case.class
                    && departure != Some(Departure::DataserverFailure)
                    && message == case.message
                {
                    continue;
                }
                format!("{class:?} {departure:?} {message:?}")
            }
        };
        let body: String = case.body.to_string().chars().take(160).collect();
        wrong.push(format!(
            "{body}\n  expected {:?} {:?}\n  got {summary}",
            case.class, case.message
        ));
    }
    assert!(
        wrong.is_empty(),
        "{} cases:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

#[test]
fn writes_the_dataserver_fails_on_answer_400_under_the_departure() {
    use Mode::{New, Patch, Put};
    let pdf_child = json!({
        "itemType": "attachment", "linkMode": "imported_file",
        "parentItem": "PARENT22", "contentType": "application/pdf"
    });
    let cases = [
        (
            New,
            None,
            json!({"itemType": "book", "deleted": "yes"}),
            "'deleted' must be a boolean",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "deleted": 2}),
            "'deleted' must be a boolean",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "title": {"text": "Nested"}}),
            "Unexpected object for property 'title'",
        ),
        (
            Patch,
            Some(book()),
            json!({"date": {}}),
            "Unexpected object for property 'date'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "accessDate": {}}),
            "Unexpected object for property 'accessDate'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "accessDate": ["2020-01-02"]}),
            "Unexpected array for property 'accessDate'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "dateAdded": {}}),
            "Unexpected object for property 'dateAdded'",
        ),
        (
            New,
            None,
            json!({"itemType": "note", "parentItem": {}}),
            "Unexpected object for property 'parentItem'",
        ),
        (
            Patch,
            Some(child_note()),
            json!({"parentItem": ["PARENT22"]}),
            "Unexpected array for property 'parentItem'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "collections": [{}]}),
            "Unexpected object in property 'collections'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "relations": {"dc:relation": [["http://zotero.org/users/1/items/ABCD2345"]]}}),
            "Unexpected array in property 'relations'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "creators": [{"creatorType": "author", "name": {}}]}),
            "Unexpected object for creator property 'name'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": [], "lastName": "L"}]}),
            "Unexpected array for creator property 'firstName'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "creators": [{"creatorType": "author", "firstName": "F", "lastName": {}}]}),
            "Unexpected object for creator property 'lastName'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "creators": [{"creatorType": {}, "name": "N"}]}),
            "Unexpected object for creator property 'creatorType'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "tags": [{"tag": "t", "type": {}}]}),
            "Unexpected object for tag property 'type'",
        ),
        (
            New,
            None,
            json!({"itemType": "attachment", "linkMode": {}}),
            "Unexpected object for property 'linkMode'",
        ),
        (
            New,
            None,
            json!({"itemType": "attachment", "linkMode": "imported_file", "contentType": {}}),
            "Unexpected object for property 'contentType'",
        ),
        (
            Patch,
            Some(pdf()),
            json!({"md5": {}}),
            "Unexpected object for property 'md5'",
        ),
        (
            Patch,
            Some(pdf()),
            json!({"filename": ["a.pdf"]}),
            "Unexpected array for property 'filename'",
        ),
        (
            Patch,
            Some(annotation("highlight")),
            json!({"annotationColor": {}}),
            "Unexpected object for property 'annotationColor'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "linkMode": "linked_url"}),
            "'linkMode' is valid only for attachment items",
        ),
        (
            Patch,
            Some(book()),
            json!({"linkMode": "linked_url"}),
            "'linkMode' is valid only for attachment items",
        ),
        (
            Patch,
            Some(book()),
            json!({"itemType": "attachment", "linkMode": "linked_url"}),
            "'linkMode' is valid only for attachment items",
        ),
        (
            New,
            None,
            json!({
                "itemType": "annotation", "parentItem": "PARENT22",
                "annotationType": "highlight", "annotationColor": "#gg0000"
            }),
            "annotationColor must be a hex color (e.g., '#FF0000')",
        ),
        (
            Patch,
            Some(annotation("highlight")),
            json!({"annotationColor": "#zzzzzz"}),
            "annotationColor must be a hex color (e.g., '#FF0000')",
        ),
        (
            New,
            None,
            json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationComment": "Aside"}),
            "'annotationType' property not provided",
        ),
        (
            Patch,
            Some(book()),
            json!({"itemType": "annotation", "parentItem": "PARENT22", "annotationComment": "Aside"}),
            "'annotationType' property not provided",
        ),
        (
            Patch,
            Some(book()),
            json!({
                "itemType": "annotation", "parentItem": "PARENT22",
                "annotationType": "highlight", "annotationText": "Quoted"
            }),
            "'annotationText' cannot be set while changing an item into an annotation",
        ),
        (
            New,
            None,
            json!({
                "itemType": "annotation", "annotationType": "highlight",
                "annotationSortIndex": "00000|000000|00000"
            }),
            "Annotation item must have a parent item",
        ),
        (
            Patch,
            Some(annotation("highlight")),
            json!({"parentItem": false, "annotationSortIndex": "00000|000000|00000"}),
            "Annotation must have a parent item",
        ),
        (
            Patch,
            Some(book()),
            json!({"parentItem": "PARENT22"}),
            "Child item must be note, attachment, or annotation",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "parentItem": false}),
            "'parentItem' is valid only for note, attachment, and annotation items",
        ),
        (
            Put,
            Some(book()),
            json!({
                "itemType": "book", "parentItem": false,
                "tags": [], "relations": {}, "collections": []
            }),
            "'parentItem' is valid only for note, attachment, and annotation items",
        ),
        (
            Patch,
            Some(child_note()),
            json!({"parentItem": SELF}),
            "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity from \
             the Advanced → Files and Folders pane of the Zotero preferences.",
        ),
        (
            Put,
            Some(pdf_child.clone()),
            json!({"itemType": "attachment", "linkMode": "imported_file", "parentItem": SELF}),
            "Item ITEMKEY2 cannot be a child of itself\n\nCheck your database integrity from \
             the Advanced → Files and Folders pane of the Zotero preferences.",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "tags": [{"tag": "t".repeat(256)}]
            }),
            "Embedded image attachments cannot have tags",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "tags": [{"tag": " "}],
                "relations": {"dc:relation": "http://zotero.org/users/1/items/ABCD2345"}
            }),
            "Embedded image attachments cannot have relations",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "relations": {"dc:relation": {}}
            }),
            "Embedded image attachments cannot have relations",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "relations": {"dc:relation": null}
            }),
            "Embedded image attachments cannot have relations",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "relations": {"dc:relation": false}
            }),
            "Embedded image attachments cannot have relations",
        ),
        (
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "embedded_image", "parentItem": "PARENT22",
                "contentType": "image/png", "relations": {"dc:relation": 0}
            }),
            "Embedded image attachments cannot have relations",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "relations": {"dc:relation": {"a": "http://zotero.org/users/1/items/ABCD2345"}}}),
            "Unexpected object in property 'relations'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "relations": {"dc:relation": {}}}),
            "Unexpected object in property 'relations'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "relations": {"mendeleyDB:documentUUID": {"a": "x"}}}),
            "Unexpected object in property 'relations'",
        ),
        (
            New,
            None,
            json!({"itemType": "book", "relations": {"mendeleyDB:documentUUID": ["x", {}]}}),
            "Unexpected object in property 'relations'",
        ),
        (
            Patch,
            Some(book()),
            json!({"relations": {"dc:relation": {}}}),
            "Unexpected object in property 'relations'",
        ),
    ];
    let mut wrong = Vec::new();
    for (mode, stored, body, message) in cases {
        let summary = match attempt(LibraryType::User, mode, stored.as_ref(), &body) {
            Ok(_) => "accepted".to_string(),
            Err(rejection) => {
                let class = rejection.class();
                let departure = rejection.departure();
                let text = rejection.message();
                if class == RejectionClass::InvalidInput
                    && departure == Some(Departure::DataserverFailure)
                    && text == message
                {
                    continue;
                }
                format!("{class:?} {departure:?} {text:?}")
            }
        };
        wrong.push(format!("{body}\n  expected {message:?}\n  got {summary}"));
    }
    assert!(
        wrong.is_empty(),
        "{} cases:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

#[test]
fn a_parent_equal_to_the_unsent_key_is_left_to_the_store() {
    for (mode, stored, body) in [
        (
            Mode::New,
            None,
            json!({"itemType": "note", "parentItem": SELF}),
        ),
        (
            Mode::Patch,
            Some(annotation("highlight")),
            json!({"parentItem": SELF}),
        ),
        (Mode::Patch, Some(image()), json!({"parentItem": SELF})),
    ] {
        let change = attempt(LibraryType::User, mode, stored.as_ref(), &body)
            .unwrap_or_else(|rejection| panic!("{body}: {}", rejection.message()));
        assert_eq!(
            change.parent(),
            Some(ParentItem::Key(ObjectKey::parse(SELF).unwrap())),
            "{body}"
        );
    }
}

#[test]
fn writes_the_dataserver_accepts_keep_the_submitted_fields() {
    use LibraryType::{Group, User};
    use Mode::{New, Patch, Put};
    let cases = [
        (
            User,
            New,
            None,
            json!({
                "itemType": "book", "title": "Kept",
                "creators": [
                    {"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"},
                    {"creatorType": "editor", "name": "Board"}
                ],
                "tags": [{"tag": "reading"}, {"tag": "7", "type": 1}],
                "collections": ["CLCT2222"],
                "relations": {
                    "dc:relation": "http://zotero.org/users/1/items/ABCD2345",
                    "owl:sameAs": [
                        "http://zotero.org/groups/2/publications/items/ABCD2346",
                        "http://zotero.org/groups/2/publications/items/ABCD2347"
                    ],
                    "mendeleyDB:documentUUID": "not a uri"
                },
                "deleted": 1, "inPublications": true,
                "accessDate": "2020-01-02T03:04:05Z", "extra": ""
            }),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "film", "creators": [{"creatorType": "author", "name": "Crew"}]
            }),
        ),
        (
            User,
            New,
            None,
            json!({"itemType": "book", "relations": [], "deleted": false}),
        ),
        (
            User,
            New,
            None,
            json!({"itemType": "book", "accessDate": "2020-01-02"}),
        ),
        (
            User,
            New,
            None,
            json!({"itemType": "book", "accessDate": ""}),
        ),
        (
            Group,
            New,
            None,
            json!({"itemType": "book", "inPublications": false}),
        ),
        (
            User,
            New,
            None,
            json!({"itemType": "note", "parentItem": false, "note": "Loose"}),
        ),
        (
            Group,
            New,
            None,
            json!({"itemType": "attachment", "linkMode": "linked_file"}),
        ),
        (
            Group,
            New,
            None,
            json!({"itemType": "attachment", "contentType": "text/plain", "linkMode": "linked_file"}),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "linked_file",
                "contentType": "text/plain", "path": "attachments:a.txt"
            }),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "imported_file",
                "filename": "Sutton - 2.4 \\AA resolution.pdf"
            }),
        ),
        (
            User,
            New,
            None,
            json!({"itemType": "attachment", "linkMode": "imported_file", "filename": "foo\\bar.pdf"}),
        ),
        (
            User,
            Put,
            Some(json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"})),
            json!({"itemType": "note", "parentItem": "23456789", "tags": [], "relations": {}}),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "highlight",
                "annotationText": "Quoted", "annotationComment": "", "annotationColor": "#ffd400",
                "annotationPageLabel": "1", "annotationSortIndex": "00000|000000|00000",
                "annotationPosition": "{\"pageIndex\":0}", "annotationAuthorName": ""
            }),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "imported_file", "parentItem": "PARENT22",
                "contentType": "application/pdf", "charset": "", "filename": "a.pdf",
                "md5": "d41d8cd98f00b204e9800998ecf8427e", "mtime": 1, "inPublications": true
            }),
        ),
        (
            User,
            New,
            None,
            json!({
                "itemType": "attachment", "linkMode": "linked_file", "path": "/tmp/a.pdf"
            }),
        ),
        (
            User,
            Patch,
            Some(pdf()),
            json!({"lastRead": 7, "md5": "", "mtime": null}),
        ),
        (User, Patch, Some(pdf()), json!({"lastRead": ""})),
        (
            User,
            Patch,
            Some(image()),
            json!({"note": "", "charset": ""}),
        ),
        (
            User,
            Patch,
            Some(child_note()),
            json!({"parentItem": null, "collections": ["CLCT2222"]}),
        ),
        (
            User,
            Patch,
            Some(child_note()),
            json!({"collections": ["CLCT2222"]}),
        ),
        (User, Patch, Some(book()), json!({"itemType": "report"})),
        (
            User,
            Patch,
            Some(annotation("underline")),
            json!({"annotationText": "Quoted"}),
        ),
        (
            User,
            Put,
            Some(book()),
            json!({
                "itemType": "book", "tags": [], "relations": {}, "collections": []
            }),
        ),
        (
            User,
            Put,
            Some(child_note()),
            json!({
                "itemType": "note", "parentItem": "PARENT22", "tags": [], "relations": {}
            }),
        ),
        (
            User,
            Put,
            Some(pdf()),
            json!({"itemType": "attachment", "linkMode": "imported_file"}),
        ),
    ];
    for (library, mode, stored, body) in cases {
        match attempt(library, mode, stored.as_ref(), &body) {
            Ok(change) => assert_eq!(&Value::Object(change.into_fields()), &body),
            Err(rejection) => panic!("{body}: {}", rejection.message()),
        }
    }
}

#[test]
fn accepted_writes_store_what_the_dataserver_stores() {
    let mut wrong = Vec::new();
    for (stored, body, expected) in [
        (
            None,
            json!({
                "itemType": "book", "volume": 5, "numberOfVolumes": 0, "edition": true,
                "series": false, "seriesNumber": 5.0, "numPages": 0.1, "place": 1e15,
                "publisher": 2.5e-5, "ISBN": -12, "extra": 12345678901234567890u64
            }),
            json!({
                "itemType": "book", "volume": "5", "numberOfVolumes": "0", "edition": "1",
                "series": "", "seriesNumber": "5", "numPages": "0.1", "place": "1.0E+15",
                "publisher": "2.5E-5", "ISBN": "-12", "extra": "1.2345678901235E+19"
            }),
        ),
        (
            Some(book()),
            json!({"title": false, "date": 2020}),
            json!({"title": "", "date": "2020"}),
        ),
        (
            None,
            json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"}),
            json!({"itemType": "note", "parentItem": "23456789", "note": "Numbered"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2020-01-02\n"}),
            json!({"itemType": "book", "accessDate": "2020-01-02"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2020-01-02 03:04:05\n"}),
            json!({"itemType": "book", "accessDate": "2020-01-02T03:04:05Z"}),
        ),
        (
            None,
            json!({
                "itemType": "book", "title": " \tTrimmed\n", "caseName": "", "court": "  ",
                "series": null, "edition": "\u{0}", "volume": "0", "place": false,
                "reporter": null, "extra": "\x0b"
            }),
            json!({
                "itemType": "book", "title": "Trimmed", "series": "", "edition": "",
                "volume": "0", "place": "", "extra": ""
            }),
        ),
        (
            Some(book()),
            json!({"title": null, "publisher": "  Press  ", "court": ""}),
            json!({"title": "", "publisher": "Press"}),
        ),
        (
            None,
            json!({"itemType": "note", "title": "", "accessDate": "", "note": "Kept"}),
            json!({"itemType": "note", "note": "Kept"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "CURRENT_TIMESTAMP"}),
            json!({"itemType": "book", "accessDate": NOW}),
        ),
        (
            None,
            json!({"itemType": "webpage", "accessDate": true}),
            json!({"itemType": "webpage", "accessDate": NOW}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2014-02-01T03:23:45+02:00"}),
            json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45-0530"}),
            json!({"itemType": "book", "accessDate": "2014-02-01T06:53:45Z"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2020-02-29 03:04:05"}),
            json!({"itemType": "book", "accessDate": "2020-02-29T03:04:05Z"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "-2020-01-02"}),
            json!({"itemType": "book", "accessDate": ""}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
            json!({"itemType": "book", "accessDate": "2014-02-01T01:23:45Z"}),
        ),
        (
            None,
            json!({"itemType": "book", "accessDate": ""}),
            json!({"itemType": "book", "accessDate": ""}),
        ),
        (
            None,
            json!({
                "itemType": "book",
                "tags": [
                    {"tag": 7, "type": "1"}, {"tag": true, "type": 0}, {"tag": 2.5},
                    {"tag": " padded\t", "type": "1.9"}, {"tag": "  "}, {"tag": false},
                    {"type": 1}, {"tag": format!("{}{}", "t".repeat(250), " ".repeat(10))}
                ]
            }),
            json!({
                "itemType": "book",
                "tags": [
                    {"tag": "7", "type": 1}, {"tag": "1"}, {"tag": "2.5"},
                    {"tag": "padded", "type": 1}, {"tag": "t".repeat(250)}
                ]
            }),
        ),
        (
            None,
            json!({
                "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink"
            }),
            json!({
                "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                "annotationColor": "#ffd400"
            }),
        ),
        (
            None,
            json!({
                "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                "annotationColor": ""
            }),
            json!({
                "itemType": "annotation", "parentItem": "PARENT22", "annotationType": "ink",
                "annotationColor": "#ffd400"
            }),
        ),
        (
            None,
            json!({"itemType": "book", "dateAdded": "2020-01-02 03:04:05\n"}),
            json!({"itemType": "book", "dateAdded": "2020-01-02T03:04:05Z"}),
        ),
        (
            None,
            json!({
                "itemType": "book",
                "creators": [{"creatorType": "author", "firstName": "", "lastName": ""}]
            }),
            json!({"itemType": "book", "creators": []}),
        ),
        (
            None,
            json!({
                "itemType": "book",
                "relations": {
                    "dc:relation": 5, "owl:sameAs": true, "dc:replaces": null,
                    "mendeleyDB:documentUUID": [false, 2.5, "x", "x"]
                }
            }),
            json!({
                "itemType": "book",
                "relations": {
                    "dc:relation": "5", "owl:sameAs": "1", "dc:replaces": "",
                    "mendeleyDB:documentUUID": ["", "2.5", "x"]
                }
            }),
        ),
        (
            None,
            json!({
                "itemType": "book",
                "relations": {
                    "owl:sameAs": ["http://zotero.org/groups/2/publications/items/ABCD2346"]
                }
            }),
            json!({
                "itemType": "book",
                "relations": {
                    "owl:sameAs": "http://zotero.org/groups/2/publications/items/ABCD2346"
                }
            }),
        ),
        (
            Some(book()),
            json!({"relations": {
                "dc:relation": [
                    "http://zotero.org/users/1/items/ABCD2345",
                    "http://zotero.org/users/1/items/ABCD2345"
                ],
                "owl:sameAs": [],
                "dc:replaces": [
                    "http://zotero.org/users/1/items/ABCD2345",
                    "http://zotero.org/users/1/items/EFGH2345"
                ]
            }}),
            json!({"relations": {
                "dc:relation": "http://zotero.org/users/1/items/ABCD2345",
                "dc:replaces": [
                    "http://zotero.org/users/1/items/ABCD2345",
                    "http://zotero.org/users/1/items/EFGH2345"
                ]
            }}),
        ),
        (
            None,
            json!({
                "itemType": "book",
                "tags": [{"tag": "t".repeat(255)}],
                "creators": [
                    {"creatorType": "author", "name": format!("{}\u{20}\u{200b}", "n".repeat(255))},
                    {"creatorType": "editor", "firstName": "\u{a0}Ada", "lastName": format!("{}\t", "l".repeat(255))}
                ]
            }),
            json!({
                "itemType": "book",
                "tags": [{"tag": "t".repeat(255)}],
                "creators": [
                    {"creatorType": "author", "name": "n".repeat(255)},
                    {"creatorType": "editor", "firstName": "Ada", "lastName": "l".repeat(255)}
                ]
            }),
        ),
        (
            Some(book()),
            json!({"creators": [
                {"lastName": " Lovelace\u{a0}", "firstName": "\tAda ", "creatorType": "editor"},
                {"creatorType": "author", "name": "  Org\u{3000}"},
                {"creatorType": "author", "name": "\u{a0}"},
                {"creatorType": "author", "name": "Dropped"}
            ]}),
            json!({"creators": [
                {"creatorType": "editor", "firstName": "Ada", "lastName": "Lovelace"},
                {"creatorType": "author", "name": "Org"}
            ]}),
        ),
    ] {
        let mode = if stored.is_some() {
            Mode::Patch
        } else {
            Mode::New
        };
        match attempt(LibraryType::User, mode, stored.as_ref(), &body) {
            Ok(change) if Value::Object(change.fields().clone()) == expected => {}
            Ok(change) => wrong.push(format!(
                "{body}\n  expected {expected}\n  got {}",
                Value::Object(change.into_fields())
            )),
            Err(rejection) => wrong.push(format!("{body}: {}", rejection.message())),
        }
    }
    assert!(
        wrong.is_empty(),
        "{} cases:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

#[test]
fn stored_creators_take_the_dataserver_key_order() {
    let change = attempt(
        LibraryType::User,
        Mode::New,
        None,
        &json!({"itemType": "book", "creators": [
            {"lastName": "Lovelace", "firstName": "Ada", "creatorType": "author"},
            {"name": "Org", "creatorType": "editor"}
        ]}),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_string(&change.fields()["creators"]).unwrap(),
        r#"[{"creatorType":"author","firstName":"Ada","lastName":"Lovelace"},{"creatorType":"editor","name":"Org"}]"#
    );
}

#[test]
fn a_numeric_stored_parent_makes_a_child() {
    let stored = json!({"itemType": "note", "parentItem": 23456789, "note": "Numbered"});
    let change = attempt(
        LibraryType::User,
        Mode::Patch,
        Some(&stored),
        &json!({"collections": ["CLCT2222"]}),
    )
    .unwrap();
    assert_eq!(change.parent(), Some(ParentItem::Detached));
}

#[test]
fn departures_are_the_dataserver_failure_and_the_note_or_attachment_type_change() {
    for (mode, stored, body, departure) in [
        (
            Mode::New,
            None,
            json!({"itemType": "book", "deleted": "yes"}),
            Departure::DataserverFailure,
        ),
        (
            Mode::New,
            None,
            json!({"itemType": "book", "deleted": 2}),
            Departure::DataserverFailure,
        ),
        (
            Mode::Patch,
            Some(book()),
            json!({"itemType": "note"}),
            Departure::NoteOrAttachmentTypeChange,
        ),
        (
            Mode::Patch,
            Some(child_note()),
            json!({"itemType": "book", "parentItem": false}),
            Departure::NoteOrAttachmentTypeChange,
        ),
        (
            Mode::Patch,
            Some(link()),
            json!({"itemType": "note"}),
            Departure::NoteOrAttachmentTypeChange,
        ),
        (
            Mode::Patch,
            Some(book()),
            json!({"itemType": "attachment"}),
            Departure::NoteOrAttachmentTypeChange,
        ),
        (
            Mode::Patch,
            Some(child_note()),
            json!({"itemType": "attachment", "linkMode": "imported_file"}),
            Departure::DataserverFailure,
        ),
    ] {
        let rejection = attempt(LibraryType::User, mode, stored.as_ref(), &body)
            .expect_err("a departure refuses the write");
        assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
        assert_eq!(rejection.departure(), Some(departure), "{body}");
    }
}

#[test]
fn an_access_date_that_names_no_calendar_date_is_refused_under_its_departure() {
    for date in [
        "2020-02-31 10:00:00",
        "2021-02-29 00:00:00\n",
        "2020-04-31",
        "2020-02-30\n",
    ] {
        let body = json!({"itemType": "book", "accessDate": date});
        let rejection = attempt(LibraryType::User, Mode::New, None, &body)
            .expect_err("an impossible date is refused");
        assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
        assert_eq!(
            rejection.departure(),
            Some(Departure::ImpossibleAccessDate),
            "{body}"
        );
        assert_eq!(
            rejection.message(),
            format!(
                "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
                 'CURRENT_TIMESTAMP' ({date})"
            ),
        );
    }
}

#[test]
fn a_nested_array_under_any_relation_predicate_is_refused() {
    for (predicate, departure) in [
        ("mendeleyDB:documentUUID", Departure::NestedRelationValue),
        ("dc:relation", Departure::DataserverFailure),
    ] {
        let uri = "http://zotero.org/users/1/items/ABCD2345";
        let body = json!({"itemType": "book", "relations": {predicate: [uri, [uri]]}});
        let rejection = attempt(LibraryType::User, Mode::New, None, &body)
            .expect_err("a nested array is refused");
        assert_eq!(rejection.class(), RejectionClass::InvalidInput, "{body}");
        assert_eq!(rejection.departure(), Some(departure), "{body}");
        assert_eq!(
            rejection.message(),
            "Unexpected array in property 'relations'"
        );
    }
}

#[test]
fn changes_expose_typed_parent_collections_and_retype() {
    let change = attempt(
        LibraryType::User,
        Mode::New,
        None,
        &json!({"itemType": "note", "parentItem": "PARENT22"}),
    )
    .unwrap();
    assert_eq!(
        change.parent(),
        Some(ParentItem::Key(ObjectKey::parse("PARENT22").unwrap()))
    );
    let change = attempt(
        LibraryType::User,
        Mode::Patch,
        Some(&child_note()),
        &json!({"collections": ["CLCT2222", "CLCT2223"]}),
    )
    .unwrap();
    assert_eq!(change.parent(), Some(ParentItem::Detached));
    assert_eq!(
        change.collections(),
        Some(&["CLCT2222", "CLCT2223"].map(|k| ObjectKey::parse(k).unwrap())[..])
    );
    let change = attempt(
        LibraryType::User,
        Mode::Patch,
        Some(&book()),
        &json!({"itemType": "thesis"}),
    )
    .unwrap();
    assert_eq!(change.item_type(), ItemType::Thesis);
    assert_eq!(change.retyped_from(), Some(ItemType::Book));
    let same = attempt(
        LibraryType::User,
        Mode::Patch,
        Some(&book()),
        &json!({"itemType": "book", "title": "Again"}),
    )
    .unwrap();
    assert_eq!(same.retyped_from(), None);
}

#[test]
fn annotation_text_over_its_limit_is_cut() {
    let text = "é".repeat(7_501);
    let change = attempt(
        LibraryType::User,
        Mode::Patch,
        Some(&annotation("highlight")),
        &json!({"annotationText": text, "annotationComment": "Kept"}),
    )
    .unwrap();
    let fields = change.into_fields();
    assert_eq!(fields["annotationText"], "é".repeat(7_500));
    assert_eq!(fields["annotationComment"], "Kept");
}

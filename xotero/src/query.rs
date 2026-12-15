use crate::handlers::exports::ExportFormat;

/// Multi-valued query parameters. axum's `Query<HashMap>` collapses repeated
/// keys, but Zotero's `tag` filter repeats the key to mean AND, so we keep every
/// occurrence and decode percent-escapes once.
pub struct Params(Vec<(String, String)>);

impl Params {
    pub fn parse(raw: Option<&str>) -> Self {
        let pairs = raw
            .and_then(|q| serde_urlencoded::from_str::<Vec<(String, String)>>(q).ok())
            .unwrap_or_default();
        Params(pairs)
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn all(&self, key: &str) -> Vec<&str> {
        self.0
            .iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

/// `itemType` filter: a value like `book || journalArticle` includes those
/// types; a `-` prefix (`-attachment`) excludes one. An item matches when its
/// type is in `include` (or `include` is empty) and not in `exclude`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct TypeFilter {
    pub include: Vec<String>,
    pub exclude: Vec<String>,
}

impl TypeFilter {
    fn parse(value: Option<&str>) -> Self {
        let mut filter = TypeFilter::default();
        let Some(value) = value else {
            return filter;
        };
        for token in value.split("||").map(str::trim).filter(|t| !t.is_empty()) {
            if let Some(neg) = token.strip_prefix('-') {
                filter.exclude.push(neg.trim().to_string());
            } else {
                filter.include.push(token.to_string());
            }
        }
        filter
    }
}

/// What `q` matches. `titleCreatorYear` (the default) searches title, creators
/// and date; `everything` additionally searches stored full-text content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QMode {
    TitleCreatorYear,
    Everything,
}

impl QMode {
    fn parse(value: Option<&str>) -> Self {
        match value {
            Some(mode) if mode.eq_ignore_ascii_case("everything") => QMode::Everything,
            _ => QMode::TitleCreatorYear,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Unsupported;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Json,
    Keys,
    Versions,
}

impl Format {
    fn parse(value: Option<&str>) -> Result<Self, Unsupported> {
        match value {
            None | Some("json") => Ok(Format::Json),
            Some("keys") => Ok(Format::Keys),
            Some("versions") => Ok(Format::Versions),
            Some(_) => Err(Unsupported),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Format::Json => "json",
            Format::Keys => "keys",
            Format::Versions => "versions",
        }
    }

    /// Upstream page size: json pages by 25 (max 100); keys and versions are
    /// unlimited unless the request names a limit.
    fn default_limit(self) -> i64 {
        match self {
            Format::Json => 25,
            Format::Keys | Format::Versions => 0,
        }
    }

    fn max_limit(self) -> Option<i64> {
        match self {
            Format::Json => Some(100),
            Format::Keys | Format::Versions => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListKind {
    Items,
    Collections,
    Searches,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Parent<'a> {
    Any,
    Top,
    Key(&'a str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sort {
    DateModified,
    DateAdded,
    Title,
    Creator,
    Date,
    ItemType,
    Publisher,
    PublicationTitle,
    JournalAbbreviation,
    Language,
    AccessDate,
    LibraryCatalog,
    CallNumber,
    Rights,
    Extra,
    AddedBy,
    ServerDateModified,
    ItemKeyList,
    CollectionKeyList,
    SearchKeyList,
}

const ITEM_TITLE_ORDER: &str = r#"(case
    when item_type in ('letter', 'interview') and (coalesce(data->>'title', '') collate "C") in ('', '0') then (
        select public.xotero_sort_title('[' || concat_ws('; ',
            case when cardinality(authors) > 0 then array_to_string(authors, ', ') end,
            case cardinality(participants)
                when 0 then label
                when 1 then prefix || participants[1]
                when 2 then prefix || participants[1] || ' and ' || participants[2]
                when 3 then prefix || participants[1] || ', ' || participants[2] || ', and ' || participants[3]
                else prefix || participants[1] || ' et al.'
            end,
            nullif(nullif(data->>'date', ''), '0')
        ) || ']')
        from (select
            case item_type when 'letter' then 'Letter' else 'Interview' end as label,
            case item_type when 'letter' then 'Letter to ' else 'Interview by ' end as prefix,
            public.xotero_sort_creators(data->'creators',
                case item_type when 'letter' then 'author' else 'interviewee' end) as authors,
            public.xotero_sort_creators(data->'creators',
                case item_type when 'letter' then 'recipient' else 'interviewer' end) as participants
        ) names
    )
    when item_type = 'case' then public.xotero_sort_title(data->>'caseName')
    when item_type = 'email' then public.xotero_sort_title(data->>'subject')
    when item_type = 'statute' then public.xotero_sort_title(data->>'nameOfAct')
    else sort_title
end) collate public.xotero_item_sort"#;

const ITEM_DATE_ORDER: &str = r#"substring(case item_type
    when 'case' then data->>'dateDecided'
    when 'patent' then data->>'issueDate'
    when 'statute' then data->>'dateEnacted'
    else data->>'date'
end from '^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$|\m\d{4}\M')"#;

impl Sort {
    const ALL: [(&'static str, Sort); 20] = [
        ("dateModified", Sort::DateModified),
        ("dateAdded", Sort::DateAdded),
        ("title", Sort::Title),
        ("creator", Sort::Creator),
        ("date", Sort::Date),
        ("itemType", Sort::ItemType),
        ("publisher", Sort::Publisher),
        ("publicationTitle", Sort::PublicationTitle),
        ("journalAbbreviation", Sort::JournalAbbreviation),
        ("language", Sort::Language),
        ("accessDate", Sort::AccessDate),
        ("libraryCatalog", Sort::LibraryCatalog),
        ("callNumber", Sort::CallNumber),
        ("rights", Sort::Rights),
        ("extra", Sort::Extra),
        ("addedBy", Sort::AddedBy),
        ("serverDateModified", Sort::ServerDateModified),
        ("itemKeyList", Sort::ItemKeyList),
        ("collectionKeyList", Sort::CollectionKeyList),
        ("searchKeyList", Sort::SearchKeyList),
    ];

    fn parse(value: &str, kind: ListKind) -> Result<Self, Unsupported> {
        let sort = Sort::ALL
            .iter()
            .find(|(name, _)| *name == value)
            .map(|(_, sort)| *sort)
            .ok_or(Unsupported)?;
        match (kind, sort) {
            (ListKind::Collections, Sort::CollectionKeyList)
            | (ListKind::Searches, Sort::SearchKeyList)
            | (_, Sort::Title | Sort::DateAdded | Sort::DateModified) => Ok(sort),
            (_, Sort::CollectionKeyList | Sort::SearchKeyList) => Err(Unsupported),
            (ListKind::Items, _) => Ok(sort),
            _ => Err(Unsupported),
        }
    }

    pub fn key_parameter(self) -> Option<&'static str> {
        match self {
            Sort::ItemKeyList => Some("itemKey"),
            Sort::CollectionKeyList => Some("collectionKey"),
            Sort::SearchKeyList => Some("searchKey"),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        Sort::ALL
            .iter()
            .find(|(_, sort)| *sort == self)
            .map(|(name, _)| *name)
            .expect("every sort is named")
    }

    /// Upstream `getDefaultDirection`: date fields newest first.
    pub fn default_direction(self) -> Direction {
        if self.name().starts_with("date") {
            Direction::Desc
        } else {
            Direction::Asc
        }
    }

    /// Upstream `getSortEmptyFirst`: these sorts order empty values as lowest
    /// instead of pushing them behind the non-empty ones.
    pub fn empty_first(self) -> bool {
        matches!(self, Sort::Title | Sort::Date)
    }

    /// The SQL expression to order collections and searches by. Their JSON has
    /// no timestamps, so the date sorts fall back to version order (`None`).
    pub fn named_order_expr(self) -> Option<&'static str> {
        match self {
            Sort::Title => Some("data->>'name'"),
            _ => None,
        }
    }

    pub fn order_expr(self) -> Option<&'static str> {
        Some(match self {
            Sort::DateModified | Sort::ServerDateModified => "data->>'dateModified'",
            Sort::DateAdded => "data->>'dateAdded'",
            Sort::Title => ITEM_TITLE_ORDER,
            Sort::Creator => "sort_creator",
            Sort::Date => ITEM_DATE_ORDER,
            Sort::ItemType => "item_type",
            Sort::Publisher => "data->>'publisher'",
            Sort::PublicationTitle => "data->>'publicationTitle'",
            Sort::JournalAbbreviation => "data->>'journalAbbreviation'",
            Sort::Language => "data->>'language'",
            Sort::AccessDate => "data->>'accessDate'",
            Sort::LibraryCatalog => "data->>'libraryCatalog'",
            Sort::CallNumber => "data->>'callNumber'",
            Sort::Rights => "data->>'rights'",
            Sort::Extra => "data->>'extra'",
            Sort::AddedBy | Sort::ItemKeyList | Sort::CollectionKeyList | Sort::SearchKeyList => {
                return None
            }
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Asc,
    Desc,
}

impl Direction {
    fn parse(value: &str) -> Result<Self, Unsupported> {
        match value {
            "asc" => Ok(Direction::Asc),
            "desc" => Ok(Direction::Desc),
            _ => Err(Unsupported),
        }
    }

    pub fn sql(self) -> &'static str {
        match self {
            Direction::Asc => "asc",
            Direction::Desc => "desc",
        }
    }
}

#[derive(Debug)]
pub struct Listing {
    pub format: Format,
    pub export: Option<ExportFormat>,
    pub sort: Sort,
    pub direction: Direction,
    pub limit: i64,
    pub start: i64,
    pub since: Option<i64>,
}

impl Listing {
    pub fn parse(params: &Params, kind: ListKind) -> Result<Self, Unsupported> {
        let requested = params.get("format");
        let export = requested.and_then(ExportFormat::parse);
        let format = if export.is_some() {
            if kind != ListKind::Items || params.get("url").is_some() {
                return Err(Unsupported);
            }
            Format::Json
        } else {
            Format::parse(requested)?
        };

        // Upstream moves `sort=asc|desc` to the direction of the default sort.
        let raw_sort = params.get("sort");
        let key_order = params.get("order").filter(|value| {
            matches!(
                *value,
                "itemKeyList" | "collectionKeyList" | "searchKeyList"
            )
        });
        let (sort, sort_direction) = if let Some(order) = key_order {
            let direction = raw_sort.and_then(|value| Direction::parse(value).ok());
            (Sort::parse(order, kind)?, direction)
        } else {
            match raw_sort {
                None => (Sort::DateModified, None),
                Some(value @ ("asc" | "desc")) => {
                    (Sort::DateModified, Some(Direction::parse(value)?))
                }
                Some(value) => (Sort::parse(value, kind)?, None),
            }
        };
        if sort.key_parameter().is_some_and(|key| {
            params
                .get(key)
                .is_none_or(|keys| keys.split(',').all(str::is_empty))
        }) {
            return Err(Unsupported);
        }
        let direction = match (sort_direction, params.get("direction")) {
            (Some(direction), _) => direction,
            (None, Some(value)) => Direction::parse(value)?,
            (None, None) => sort.default_direction(),
        };

        // Like upstream, a non-positive or unparseable limit keeps the default.
        let limit = if kind == ListKind::Items && params.get("itemKey").is_some() {
            100
        } else {
            match params.get("limit").and_then(|s| s.parse::<i64>().ok()) {
                Some(n) if n > 0 => format.max_limit().map_or(n, |max| n.min(max)),
                _ => format.default_limit(),
            }
        };
        let start = params
            .get("start")
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| *n >= 0)
            .unwrap_or(0);
        let since = params
            .get("since")
            .map(|s| s.parse::<i64>().map_err(|_| Unsupported))
            .transpose()?;

        Ok(Listing {
            format,
            export,
            sort,
            direction,
            limit,
            start,
            since,
        })
    }

    /// Upstream `getNonDefaultParams` without `start`: the query parameters a
    /// `Link` URL must repeat, sorted by name. Parameters upstream does not know
    /// (such as `key`) are dropped.
    pub fn link_params(&self, params: &Params) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        if let Some(export) = self.export {
            out.push(("format".into(), export.name.into()));
        } else if self.format != Format::Json {
            out.push(("format".into(), self.format.name().into()));
        }
        if self.sort != Sort::DateModified {
            out.push(("sort".into(), self.sort.name().into()));
        }
        if self.direction != self.sort.default_direction() {
            out.push(("direction".into(), self.direction.sql().into()));
        }
        if self.limit != self.format.default_limit() {
            out.push(("limit".into(), self.limit.to_string()));
        }
        if let Some(since) = self.since {
            out.push(("since".into(), since.to_string()));
        }
        let key_parameter = self.sort.key_parameter().unwrap_or("itemKey");
        if let Some(keys) = params.get(key_parameter) {
            out.push((key_parameter.into(), keys.into()));
        }
        out.extend(
            params
                .all("tag")
                .into_iter()
                .filter(|value| !value.trim().is_empty())
                .map(|value| ("tag".into(), value.into())),
        );
        for (name, default) in FILTER_DEFAULTS {
            if name == key_parameter {
                continue;
            }
            let values = params.all(name);
            if values.is_empty() {
                continue;
            }
            // PHP turns a repeated parameter into an array and joins it with ','.
            let value = values.join(",");
            if value != default {
                out.push((name.into(), value));
            }
        }
        out.sort();
        out
    }

    /// The `order by` list for a listing sorted by `expr`: upstream's
    /// empty-value rule, then version and key in the same direction. Without
    /// `expr` the listing orders by version and key alone.
    pub fn order_by(&self, expr: Option<&str>) -> String {
        let dir = self.direction.sql();
        let Some(expr) = expr else {
            return format!("version {dir}, key {dir}");
        };
        let sort = if self.sort.empty_first() {
            let nulls = match self.direction {
                Direction::Asc => "first",
                Direction::Desc => "last",
            };
            format!("nullif({expr}, '') {dir} nulls {nulls}")
        } else if self.sort == Sort::Creator {
            let nulls = match self.direction {
                Direction::Asc => "last",
                Direction::Desc => "first",
            };
            format!("{expr} {dir} nulls {nulls}")
        } else {
            format!("coalesce({expr}, '') = '' {dir}, {expr} {dir}")
        };
        format!("{sort}, version {dir}, key {dir}")
    }
}

/// Upstream filter parameters and their defaults, as `getNonDefaultParams`
/// compares them. `includeTrashed` defaults to 0, which PHP equates with "0".
const FILTER_DEFAULTS: [(&str, &str); 8] = [
    ("collectionKey", ""),
    ("include", "data"),
    ("includeTrashed", "0"),
    ("itemType", ""),
    ("q", ""),
    ("qmode", ""),
    ("searchKey", ""),
    ("tagType", ""),
];

#[derive(Debug, PartialEq, Eq)]
pub enum TrashFilter {
    Exclude,
    Include,
    Only,
}

#[derive(Debug, PartialEq, Eq)]
pub struct TagFilter {
    pub names: Vec<String>,
    pub negated: bool,
}

fn tag_names(group: &str) -> Vec<String> {
    let space = |byte: u8| matches!(byte, b' ' | b'\t' | b'\n' | b'\x0B' | b'\x0C' | b'\r');
    let bytes = group.as_bytes();
    let mut names = Vec::new();
    let mut start = 0;
    let mut from = 0;
    while let Some(offset) = group[from..].find("||") {
        let bar = from + offset;
        let mut lead = bar;
        while lead > start && space(bytes[lead - 1]) {
            lead -= 1;
        }
        let mut end = bar + 2;
        while end < bytes.len() && space(bytes[end]) {
            end += 1;
        }
        if lead < bar && end > bar + 2 {
            names.push(&group[start..lead]);
            start = end;
            from = end;
        } else {
            from = bar + 1;
        }
    }
    names.push(&group[start..]);
    names
        .into_iter()
        .map(|name| name.replace(r"\||", "||"))
        .collect()
}

// Follows dataserver Zotero_API::getSearchParamValues plus the unescape in zotero/dataserver#143.
fn tag_groups(groups: Vec<&str>) -> Vec<TagFilter> {
    groups
        .into_iter()
        .map(|group| group.trim_matches([' ', '\t', '\n', '\r', '\0', '\x0B']))
        .filter(|group| !group.is_empty())
        .map(|group| {
            let negated = group.starts_with('-');
            let group = if negated || group.starts_with(r"\-") {
                &group[1..]
            } else {
                group
            };
            TagFilter {
                names: tag_names(group),
                negated,
            }
        })
        .collect()
}

#[derive(Debug)]
pub struct ItemQuery {
    pub q: Option<String>,
    pub qmode: QMode,
    pub item_type: TypeFilter,
    pub item_keys: Option<Vec<String>>,
    pub tags: Vec<TagFilter>,
    pub listing: Listing,
    pub trash: TrashFilter,
    pub top: bool,
    pub publications: bool,
    pub collection: Option<String>,
}

impl ItemQuery {
    pub fn from_params(params: &Params) -> Result<Self, Unsupported> {
        let q = params
            .get("q")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let item_keys = params.get("itemKey").map(|keys| {
            keys.split(',')
                .filter(|key| xotero_model::key::ObjectKey::parse(key).is_some())
                .map(String::from)
                .collect::<Vec<_>>()
        });

        let tags = tag_groups(params.all("tag"));

        let trash = match params.get("includeTrashed") {
            Some("1" | "true") => TrashFilter::Include,
            _ => TrashFilter::Exclude,
        };

        let listing = Listing::parse(params, ListKind::Items)?;
        if listing.sort == Sort::ItemKeyList && item_keys.as_ref().is_none_or(Vec::is_empty) {
            return Err(Unsupported);
        }

        Ok(ItemQuery {
            q,
            qmode: QMode::parse(params.get("qmode")),
            item_type: TypeFilter::parse(params.get("itemType")),
            item_keys,
            tags,
            listing,
            trash,
            top: false,
            publications: false,
            collection: None,
        })
    }
}

#[derive(Clone, Copy)]
pub enum TagScope {
    Publications,
    Library,
    Items,
    Top,
    Trash,
    Collection,
    CollectionTop,
}

#[derive(Clone, Copy)]
pub enum TagSort {
    Title,
    NumItems,
    DateAdded,
    DateModified,
    ServerDateModified,
}

impl TagSort {
    fn name(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::NumItems => "numItems",
            Self::DateAdded => "dateAdded",
            Self::DateModified => "dateModified",
            Self::ServerDateModified => "serverDateModified",
        }
    }

    pub fn sql(self) -> &'static str {
        match self {
            Self::Title => "lower(tag)",
            Self::NumItems => "num_items",
            Self::DateAdded => "first_version",
            Self::DateModified | Self::ServerDateModified => "last_version",
        }
    }

    fn default_direction(self) -> Direction {
        match self {
            Self::DateAdded | Self::DateModified => Direction::Desc,
            _ => Direction::Asc,
        }
    }
}

pub struct TagQuery {
    pub items: Option<ItemQuery>,
    pub collection: Option<String>,
    pub names: Option<Vec<String>>,
    pub include_types: Vec<i32>,
    pub exclude_types: Vec<i32>,
    pub terms: Vec<String>,
    pub starts_with: bool,
    pub since: Option<i64>,
    pub start: i64,
    pub limit: i64,
    pub sort: TagSort,
    pub direction: Direction,
}

impl TagQuery {
    pub fn parse(
        params: &Params,
        scope: TagScope,
        collection: Option<String>,
    ) -> Result<Self, Unsupported> {
        if !matches!(params.get("format"), None | Some("json")) {
            return Err(Unsupported);
        }
        let (sort, sort_direction) = match params.get("sort").or_else(|| params.get("order")) {
            None | Some("dateModified") => (TagSort::DateModified, None),
            Some(value @ ("asc" | "desc")) => {
                (TagSort::DateModified, Some(Direction::parse(value)?))
            }
            Some("title") => (TagSort::Title, None),
            Some("numItems") => (TagSort::NumItems, None),
            Some("dateAdded") => (TagSort::DateAdded, None),
            Some("serverDateModified") => (TagSort::ServerDateModified, None),
            _ => return Err(Unsupported),
        };
        let direction = sort_direction
            .or(params.get("direction").map(Direction::parse).transpose()?)
            .unwrap_or_else(|| sort.default_direction());
        let starts_with = match params.get("qmode").map(str::to_ascii_lowercase).as_deref() {
            None | Some("contains") => false,
            Some("startswith") => true,
            _ => return Err(Unsupported),
        };
        let names = match params.all("tag").as_slice() {
            [] | [""] => None,
            [value] => Some(value.split(" || ").map(String::from).collect()),
            _ => return Err(Unsupported),
        };
        let mut include_types = Vec::new();
        let mut exclude_types = Vec::new();
        for group in tag_groups(params.all("tagType")) {
            let types = if group.negated {
                &mut exclude_types
            } else {
                &mut include_types
            };
            for name in group.names.iter().filter(|name| !name.is_empty()) {
                types.push(name.parse().map_err(|_| Unsupported)?);
            }
        }
        let since = params
            .get("since")
            .map(str::parse)
            .transpose()
            .map_err(|_| Unsupported)?;
        let start = params
            .get("start")
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0)
            .max(0);
        let limit = params
            .get("limit")
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|n| *n > 0)
            .unwrap_or(25)
            .min(100);
        let items = match scope {
            TagScope::Library => None,
            _ => {
                let item_params = Params(
                    params
                        .0
                        .iter()
                        .filter_map(|(key, value)| {
                            let name = match key.as_str() {
                                "itemQ" => "q",
                                "itemQMode" => "qmode",
                                "itemTag" => "tag",
                                "itemKey" | "itemType" | "includeTrashed" => key,
                                _ => return None,
                            };
                            Some((name.to_string(), value.clone()))
                        })
                        .collect(),
                );
                let mut items = ItemQuery::from_params(&item_params)?;
                items.publications = matches!(scope, TagScope::Publications);
                items.top = matches!(scope, TagScope::Top | TagScope::CollectionTop);
                if matches!(scope, TagScope::Trash) {
                    items.trash = TrashFilter::Only;
                }
                Some(items)
            }
        };
        Ok(Self {
            items,
            collection,
            names,
            include_types,
            exclude_types,
            terms: params
                .all("q")
                .into_iter()
                .filter(|term| !term.is_empty())
                .map(String::from)
                .collect(),
            starts_with,
            since,
            start,
            limit,
            sort,
            direction,
        })
    }

    pub fn link_params(&self, params: &Params) -> Vec<(String, String)> {
        let mut pairs = Vec::new();
        if !matches!(self.sort, TagSort::DateModified) {
            pairs.push(("sort".into(), self.sort.name().into()));
        }
        if self.direction != self.sort.default_direction() {
            pairs.push(("direction".into(), self.direction.sql().into()));
        }
        if self.limit != 25 {
            pairs.push(("limit".into(), self.limit.to_string()));
        }
        if let Some(since) = self.since {
            pairs.push(("since".into(), since.to_string()));
        }
        if let Some(mode) = params.get("qmode") {
            pairs.push(("qmode".into(), mode.to_ascii_lowercase()));
        }
        pairs.extend(
            params
                .0
                .iter()
                .filter(|(key, value)| {
                    !value.is_empty()
                        && (matches!(key.as_str(), "tag" | "tagType" | "q")
                            || self.items.is_some()
                                && matches!(
                                    key.as_str(),
                                    "itemQ"
                                        | "itemQMode"
                                        | "itemTag"
                                        | "itemKey"
                                        | "itemType"
                                        | "includeTrashed"
                                ))
                })
                .cloned(),
        );
        pairs.sort_by(|a, b| a.0.cmp(&b.0));
        pairs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(raw: &str) -> ItemQuery {
        ItemQuery::from_params(&Params::parse(Some(raw))).unwrap()
    }

    #[test]
    fn a_bare_tag_type_negation_filters_nothing() {
        let params = Params::parse(Some("tagType=-&tagType=1"));
        let q = TagQuery::parse(&params, TagScope::Library, None).unwrap();
        assert_eq!(q.include_types, [1]);
        assert!(q.exclude_types.is_empty());
    }

    #[test]
    fn facet_params_keep_tag_and_item_search_separate() {
        let params = Params::parse(Some(
            "q=Query&qmode=startswith&tag=tag-value&itemQ=Title&itemQMode=everything&itemTag=z&itemTag=-a",
        ));
        let q = TagQuery::parse(&params, TagScope::Trash, None).unwrap();
        assert_eq!(q.terms, ["Query"]);
        assert!(q.starts_with);
        assert_eq!(q.names.as_deref(), Some(&["tag-value".to_string()][..]));
        assert_eq!(
            q.link_params(&params),
            [
                ("itemQ".into(), "Title".into()),
                ("itemQMode".into(), "everything".into()),
                ("itemTag".into(), "z".into()),
                ("itemTag".into(), "-a".into()),
                ("q".into(), "Query".into()),
                ("qmode".into(), "startswith".into()),
                ("tag".into(), "tag-value".into()),
            ]
        );
        let items = q.items.unwrap();
        assert_eq!(items.q.as_deref(), Some("Title"));
        assert_eq!(items.qmode, QMode::Everything);
        assert_eq!(items.trash, TrashFilter::Only);
        assert_eq!(items.tags[0].names, ["z"]);
        assert!(!items.tags[0].negated);
        assert_eq!(items.tags[1].names, ["a"]);
        assert!(items.tags[1].negated);

        let q = TagQuery::parse(&params, TagScope::Library, None).unwrap();
        assert!(q.items.is_none());
        assert!(q
            .link_params(&params)
            .iter()
            .all(|(key, _)| !key.starts_with("item")));
    }

    #[test]
    fn defaults_when_empty() {
        let q = query("");
        assert!(q.q.is_none());
        assert_eq!(q.qmode, QMode::TitleCreatorYear);
        assert_eq!(q.listing.sort, Sort::DateModified);
        assert_eq!(q.listing.direction, Direction::Desc);
        assert_eq!(q.listing.limit, 25);
        assert_eq!(q.listing.start, 0);
        assert_eq!(q.trash, TrashFilter::Exclude);
        assert!(q.tags.is_empty());
        assert_eq!(q.item_type, TypeFilter::default());
        assert!(!q.top);
        assert!(q.collection.is_none());
    }

    #[test]
    fn blank_q_is_dropped() {
        assert!(query("q=").q.is_none());
        assert!(query("q=%20%20").q.is_none());
        assert_eq!(query("q=rust").q.as_deref(), Some("rust"));
    }

    #[test]
    fn qmode_everything_opt_in() {
        assert_eq!(query("qmode=everything").qmode, QMode::Everything);
        assert_eq!(
            query("qmode=titleCreatorYear").qmode,
            QMode::TitleCreatorYear
        );
        assert_eq!(query("qmode=bogus").qmode, QMode::TitleCreatorYear);
    }

    #[test]
    fn item_type_includes_and_excludes() {
        let f = query("itemType=book || journalArticle").item_type;
        assert_eq!(f.include, vec!["book", "journalArticle"]);
        assert!(f.exclude.is_empty());

        let f = query("itemType=-note || -attachment").item_type;
        assert!(f.include.is_empty());
        assert_eq!(f.exclude, vec!["note", "attachment"]);

        let f = query("itemType=book || -note").item_type;
        assert_eq!(f.include, vec!["book"]);
        assert_eq!(f.exclude, vec!["note"]);
    }

    #[test]
    fn tags_repeat_for_and_pipe_for_or() {
        let q = query("tag=urgent&tag=todo || later");
        assert_eq!(
            q.tags,
            [
                TagFilter {
                    names: vec!["urgent".into()],
                    negated: false,
                },
                TagFilter {
                    names: vec!["todo".into(), "later".into()],
                    negated: false,
                },
            ]
        );
    }

    #[test]
    fn negative_tag_groups_and_literal_hyphen_are_distinct() {
        let q = query("tag=-one%20||%20two&tag=%5C-literal");
        assert_eq!(
            q.tags,
            [
                TagFilter {
                    names: vec!["one".into(), "two".into()],
                    negated: true,
                },
                TagFilter {
                    names: vec!["-literal".into()],
                    negated: false,
                },
            ]
        );
    }

    #[test]
    fn escaped_tag_delimiters_are_literal_in_items_and_facets() {
        let literal = "%5C-literal%20%5C%7C%7C%20delimiter";
        let q = query(&format!("tag={literal}&tag=-one%20||%20two"));
        assert_eq!(q.tags[0].names, ["-literal || delimiter"]);
        assert!(!q.tags[0].negated);
        assert_eq!(q.tags[1].names, ["one", "two"]);
        assert!(q.tags[1].negated);

        let params = Params::parse(Some(&format!("itemTag={literal}")));
        let q = TagQuery::parse(&params, TagScope::Top, None).unwrap();
        let items = q.items.unwrap();
        assert_eq!(items.tags[0].names, ["-literal || delimiter"]);
        assert!(!items.tags[0].negated);
    }

    #[test]
    fn or_needs_surrounding_whitespace_and_blank_names_stay() {
        let q = query("tag=aa||bb&tag=-&tag=%20&tag=aa%20||%20b%5C||c");
        assert_eq!(
            q.tags,
            [
                TagFilter {
                    names: vec!["aa||bb".into()],
                    negated: false,
                },
                TagFilter {
                    names: vec!["".into()],
                    negated: true,
                },
                TagFilter {
                    names: vec!["aa".into(), "b||c".into()],
                    negated: false,
                },
            ]
        );
    }

    #[test]
    fn limit_is_clamped_and_start_floored() {
        assert_eq!(query("limit=500").listing.limit, 100);
        assert_eq!(query("limit=0").listing.limit, 25);
        assert_eq!(query("limit=-3").listing.limit, 25);
        assert_eq!(query("limit=10").listing.limit, 10);
        assert_eq!(query("start=-5").listing.start, 0);
        assert_eq!(query("start=40").listing.start, 40);
    }

    #[test]
    fn include_trashed_opt_in() {
        for value in ["1", "true"] {
            assert_eq!(
                query(&format!("includeTrashed={value}")).trash,
                TrashFilter::Include
            );
        }
        for value in ["0", "false", "TRUE", "other", ""] {
            assert_eq!(
                query(&format!("includeTrashed={value}")).trash,
                TrashFilter::Exclude
            );
        }
    }

    #[test]
    fn sort_and_direction_whitelist() {
        assert_eq!(query("sort=title").listing.sort, Sort::Title);
        assert_eq!(query("sort=creator").listing.sort, Sort::Creator);
        assert_eq!(query("direction=asc").listing.direction, Direction::Asc);
        assert_eq!(Sort::Creator.order_expr(), Some("sort_creator"));
        assert_eq!(query("sort=date").listing.sort, Sort::Date);
        assert_eq!(Sort::Date.order_expr(), Some(ITEM_DATE_ORDER));
        assert_eq!(Sort::ItemType.order_expr(), Some("item_type"));
    }

    fn listing(raw: &str, kind: ListKind) -> Result<Listing, Unsupported> {
        Listing::parse(&Params::parse(Some(raw)), kind)
    }

    #[test]
    fn listing_rejects_unsupported_requests() {
        for raw in [
            "format=bogus",
            "format=atom",
            "format=bib",
            "sort=bogus",
            "sort=numItems",
            "sort=itemKeyList",
            "direction=sideways",
            "since=abc",
        ] {
            assert!(listing(raw, ListKind::Items).is_err(), "{raw}");
        }
        assert!(listing("sort=creator", ListKind::Collections).is_err());
        assert!(listing("sort=publisher", ListKind::Searches).is_err());
    }

    #[test]
    fn item_export_uses_the_listing_window_and_rejects_remote_input() {
        let params = Params::parse(Some("format=bibtex&start=10&limit=200"));
        let export = Listing::parse(&params, ListKind::Items).unwrap();
        assert_eq!((export.start, export.limit), (10, 100));
        assert_eq!(
            export.link_params(&params),
            pairs(&[("format", "bibtex"), ("limit", "100")])
        );
        assert!(Listing::parse(&params, ListKind::Collections).is_err());
        assert!(listing(
            "format=bibtex&url=https%3A%2F%2Fexample.test",
            ListKind::Items
        )
        .is_err());
    }

    #[test]
    fn listing_defaults_follow_upstream() {
        let l = listing("", ListKind::Items).unwrap();
        assert_eq!(l.format, Format::Json);
        assert_eq!(l.sort, Sort::DateModified);
        assert_eq!(l.direction, Direction::Desc);
        assert_eq!((l.limit, l.start, l.since), (25, 0, None));
        assert_eq!(listing("format=keys", ListKind::Items).unwrap().limit, 0);
        assert_eq!(
            listing("format=versions", ListKind::Items).unwrap().limit,
            0
        );
        assert_eq!(
            listing("format=keys&limit=500", ListKind::Items)
                .unwrap()
                .limit,
            500
        );
        assert_eq!(listing("limit=500", ListKind::Items).unwrap().limit, 100);
        assert_eq!(listing("limit=0", ListKind::Items).unwrap().limit, 25);
        assert_eq!(
            listing("since=17", ListKind::Items).unwrap().since,
            Some(17)
        );
    }

    #[test]
    fn selected_item_sort_requires_keys_and_accepts_legacy_alias() {
        let input = "itemKey=QBQQK223,QART2223";
        let modern = listing(&format!("{input}&sort=itemKeyList"), ListKind::Items).unwrap();
        let legacy = listing(
            &format!("{input}&order=itemKeyList&sort=asc"),
            ListKind::Items,
        )
        .unwrap();
        assert_eq!(modern.sort.name(), "itemKeyList");
        assert_eq!(modern.sort, legacy.sort);
        assert_eq!(modern.direction, Direction::Asc);
        assert_eq!(legacy.direction, Direction::Asc);
        assert!(listing("itemKey=&sort=itemKeyList", ListKind::Items).is_err());
    }

    #[test]
    fn selected_item_paging_preserves_filter_groups() {
        assert_eq!(
            link_params("itemKey=QBQQK223,QART2223&format=keys&tag=shared&tag=-blocked"),
            pairs(&[
                ("format", "keys"),
                ("itemKey", "QBQQK223,QART2223"),
                ("limit", "100"),
                ("tag", "-blocked"),
                ("tag", "shared"),
            ])
        );
    }

    #[test]
    fn direction_defaults_by_sort() {
        let dir = |raw| listing(raw, ListKind::Items).unwrap().direction;
        assert_eq!(dir("sort=title"), Direction::Asc);
        assert_eq!(dir("sort=publisher"), Direction::Asc);
        assert_eq!(dir("sort=addedBy"), Direction::Asc);
        assert_eq!(dir("sort=date"), Direction::Desc);
        assert_eq!(dir("sort=dateAdded"), Direction::Desc);
        assert_eq!(dir("sort=title&direction=desc"), Direction::Desc);
        let l = listing("sort=asc", ListKind::Items).unwrap();
        assert_eq!((l.sort, l.direction), (Sort::DateModified, Direction::Asc));
    }

    #[test]
    fn collections_and_searches_accept_their_sorts() {
        for kind in [ListKind::Collections, ListKind::Searches] {
            for raw in [
                "sort=title",
                "sort=dateAdded",
                "sort=dateModified",
                "format=keys",
                "format=versions",
            ] {
                assert!(listing(raw, kind).is_ok(), "{raw}");
            }
        }
    }

    fn link_params(raw: &str) -> Vec<(String, String)> {
        let params = Params::parse(Some(raw));
        Listing::parse(&params, ListKind::Items)
            .unwrap()
            .link_params(&params)
    }

    fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
        list.iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn link_params_keep_only_non_defaults_sorted() {
        assert!(link_params("").is_empty());
        assert!(
            link_params("format=json&sort=dateModified&direction=desc&limit=25&start=5").is_empty()
        );
        assert_eq!(
            link_params("sort=title&key=secret"),
            pairs(&[("sort", "title")])
        );
        assert_eq!(
            link_params("sort=date&direction=desc"),
            pairs(&[("sort", "date")])
        );
        assert_eq!(
            link_params("sort=title&direction=desc"),
            pairs(&[("direction", "desc"), ("sort", "title")])
        );
        assert_eq!(
            link_params("sort=title&limit=25&format=keys"),
            pairs(&[("format", "keys"), ("limit", "25"), ("sort", "title")])
        );
        assert_eq!(
            link_params("since=17&q=rust&includeTrashed=0&tag=a&tag=b&itemType=book&include=data"),
            pairs(&[
                ("itemType", "book"),
                ("q", "rust"),
                ("since", "17"),
                ("tag", "a"),
                ("tag", "b"),
            ])
        );
        assert_eq!(link_params("sort=asc"), pairs(&[("direction", "asc")]));
    }

    #[test]
    fn server_date_modified_sorts_by_date_modified() {
        let l = listing("sort=serverDateModified", ListKind::Items).unwrap();
        assert_eq!(l.sort.order_expr(), Some("data->>'dateModified'"));
        assert_eq!(l.direction, Direction::Asc);
    }

    #[test]
    fn order_by_ties_break_on_version_then_key() {
        let order = |raw| {
            let l = listing(raw, ListKind::Items).unwrap();
            l.order_by(l.sort.order_expr())
        };
        assert_eq!(
            order("sort=title"),
            format!("nullif({ITEM_TITLE_ORDER}, '') asc nulls first, version asc, key asc")
        );
        assert_eq!(
            order("sort=date"),
            format!("nullif({ITEM_DATE_ORDER}, '') desc nulls last, version desc, key desc")
        );
        assert_eq!(
            order("sort=creator"),
            "sort_creator asc nulls last, version asc, key asc"
        );
        assert_eq!(
            order(""),
            "coalesce(data->>'dateModified', '') = '' desc, data->>'dateModified' desc, \
             version desc, key desc"
        );
    }

    #[test]
    fn collections_and_searches_order_by_name_or_version() {
        let order = |raw, kind| {
            let l = listing(raw, kind).unwrap();
            l.order_by(l.sort.named_order_expr())
        };
        for kind in [ListKind::Collections, ListKind::Searches] {
            assert_eq!(
                order("sort=title", kind),
                "nullif(data->>'name', '') asc nulls first, version asc, key asc"
            );
            assert_eq!(order("", kind), "version desc, key desc");
            assert_eq!(
                order("sort=dateAdded&direction=asc", kind),
                "version asc, key asc"
            );
        }
    }
}

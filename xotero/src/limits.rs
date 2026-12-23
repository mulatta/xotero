pub const KIB: usize = 1024;
pub const MIB: usize = 1024 * KIB;

pub const IDLE: usize = 48 * MIB;
pub const CONNECTION: usize = 2 * MIB;

pub const MAX_BATCH: usize = 16 * MIB;
pub const MAX_COMMANDS: usize = 100;
pub const MAX_VALUE: usize = 64 * KIB;
pub const MAX_CREATORS: usize = 5_000;
pub const MAX_CREATORS_BYTES: usize = 512 * KIB;
pub const MAX_NOTE: usize = 2 * MIB;
pub const MAX_COMMAND_BYTES: usize = 2 * MIB;
pub const MAX_COMMAND_CELLS: usize = 200;
pub const MAX_NAMES_AND_CELLS: usize = 20_000;
pub const MAX_NAME: usize = 1024;
pub const MAX_CONTENT_TYPE: usize = 255;
pub const MAX_FILE: u64 = u32::MAX as u64;
pub const MAX_CELLS_READ: usize = 10_000;
pub const PAGE_ENTRIES: usize = 1_000;
pub const PAGE_BYTES: usize = 4 * MIB;
pub const LARGE_TEXT: usize = 64 * KIB;

pub const MAX_FILE_TEXT: usize = MIB;
pub const MAX_QUERY: usize = 256;
pub const MAX_RESULTS: usize = 1_000;

pub const MAX_IDENTIFIER: usize = KIB;
pub const LOOKUP_ANSWER: usize = MIB;
pub const MAX_IMPORT: usize = MIB;
pub const CONVERT_ANSWER: usize = 16 * MIB;
pub const ANSWER_ENTRIES: usize = 200_000;
pub const MAX_EXPORT: usize = 64 * KIB;
pub const EXPORT_RECORDS: usize = 500;
pub const EXPORT_CELLS: usize = 50_000;
pub const EXPORT_VALUES: usize = 4 * MIB;
pub const EXPORT_ANSWER: usize = 16 * MIB;

pub const MAX_FORM: usize = 64 * KIB;
pub const MAX_PASSWORD_CHANGE: usize = 16 * KIB;
pub const MAX_LIST: usize = 4 * MIB;
pub const MAX_GROUPS: usize = 10_000;
pub const MAX_FILES_DELETED: usize = 20_000;

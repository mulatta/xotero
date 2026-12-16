macro_rules! named {
    ($(#[$meta:meta])* $vis:vis enum $ty:ident { $($variant:ident = $name:literal,)* }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        $vis enum $ty {
            $($variant,)*
        }

        impl $ty {
            pub const ALL: &'static [Self] = &[$(Self::$variant,)*];

            pub const fn name(self) -> &'static str {
                match self {
                    $(Self::$variant => $name,)*
                }
            }

            pub fn from_name(name: &str) -> Option<Self> {
                match name {
                    $($name => Some(Self::$variant),)*
                    _ => None,
                }
            }
        }
    };
}

pub mod collection;
#[cfg(test)]
mod fuzz;
pub mod item;
pub mod item_type;
pub mod key;
pub mod metadata;
mod php;
pub mod property;
mod relations;
pub mod search;
pub mod validation;

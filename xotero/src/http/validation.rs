use crate::domain::GroupId;

pub(crate) fn path_user_id(path: &str) -> Result<Option<i64>, ()> {
    let mut segments = path.split('/');
    if segments.next() != Some("") || segments.next() != Some("users") {
        return Ok(None);
    }
    let id = segments.next().ok_or(())?.parse().map_err(|_| ())?;
    Ok(Some(id))
}

pub(crate) fn path_group_data_id(path: &str) -> Result<Option<GroupId>, ()> {
    let segments: Vec<_> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.first() != Some(&"groups") || segments.len() < 3 {
        return Ok(None);
    }
    let raw = segments[1].parse().map_err(|_| ())?;
    GroupId::new(raw).map(Some).ok_or(())
}

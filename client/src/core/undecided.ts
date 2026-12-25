export const undecided = "(d.state <> 'waiting' or l.state = 'lost')";
export const open = `library l cross join edit d indexed by edit_state
  on d.library = l.id and d.state in ('waiting', 'aside', 'expired', 'refused')`;
export const ofFile = "exists(select 1 from upload u where u.edit = d.id)";

fn vcdiff_int(mut value: usize) -> Vec<u8> {
    let mut bytes = vec![(value & 127) as u8];
    value >>= 7;
    while value > 0 {
        bytes.insert(0, 128 | (value & 127) as u8);
        value >>= 7;
    }
    bytes
}

pub fn append_newline_delta(source_size: usize) -> Vec<u8> {
    let copy_then_add = [vec![19], vcdiff_int(source_size), vec![2]].concat();
    let window = [
        vcdiff_int(source_size + 1),
        vec![0, 1],
        vcdiff_int(copy_then_add.len()),
        vec![1, b'\n'],
        copy_then_add,
        vec![0],
    ]
    .concat();
    [
        vec![0xd6, 0xc3, 0xc4, 0, 0, 1],
        vcdiff_int(source_size),
        vec![0],
        vcdiff_int(window.len()),
        window,
    ]
    .concat()
}

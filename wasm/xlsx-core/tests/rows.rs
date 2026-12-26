//! Writes rows and reads them back.

use simd_core::crc32;
use xlsx_core::XlsxWriter;

/// Gives the writer `input` the way JavaScript does.
fn fill(writer: &mut XlsxWriter, input: &[u8]) {
    let room = writer.input_ptr(input.len()) as *mut u8;
    // SAFETY: `input_ptr` made room for that many bytes.
    unsafe { room.copy_from_nonoverlapping(input.as_ptr(), input.len()) };
}

fn write_rows(writer: &mut XlsxWriter, count: usize, cells: &[f64], text: &str) {
    let mut input: Vec<u8> = cells.iter().flat_map(|cell| cell.to_le_bytes()).collect();
    input.extend_from_slice(text.as_bytes());
    fill(writer, &input);
    writer.write_rows(count, text.len());
}

/// Ends the entry and returns its text.
fn finish(writer: &mut XlsxWriter) -> String {
    writer.end_entry();
    // SAFETY: the output lasts until the writer is used again.
    let output =
        unsafe { std::slice::from_raw_parts(writer.out_ptr() as *const u8, writer.out_len()) };
    let mut xml = vec![0; writer.size() as usize + 1];
    let mut inflater = inflate_core::Inflater::new();
    let (used, written) = inflate_core::inflate(&mut inflater, output, &mut xml).unwrap();
    assert_eq!((used, written), (output.len(), writer.size() as usize));
    xml.truncate(written);
    assert_eq!(crc32(&xml, 0), writer.crc());
    writer.clear_out();
    String::from_utf8(xml).unwrap()
}

#[test]
fn writes_each_kind_of_cell() {
    let mut writer = XlsxWriter::new();
    fill(&mut writer, b"<sheetData>");
    writer.write(11);
    writer.begin_rows(9, true);
    writer.number_column(0);
    writer.text_column(3);
    writer.choice_column();
    writer.add_choice(2, "a & b", 4);
    writer.add_choice(2, "<c>", 0);
    let cells = [20.0, 1.5, 0.0, 18.0, f64::NAN, 1.0];
    write_rows(&mut writer, 2, &cells, " x\u{1}<\u{ffff}\0\0");
    let expected = concat!(
        "<sheetData>",
        r#"<row r="9" ht="20" customHeight="1"><c r="A9"><v>1.5</v></c>"#,
        r#"<c r="B9" s="3" t="inlineStr"><is><t xml:space="preserve"> x&lt;</t></is></c>"#,
        r#"<c r="C9" s="4" t="inlineStr"><is><t>a &amp; b</t></is></c></row>"#,
        r#"<row r="10" ht="18" customHeight="1">"#,
        r#"<c r="C10" t="inlineStr"><is><t>&lt;c&gt;</t></is></c></row>"#,
    );
    assert_eq!(finish(&mut writer), expected);

    // The writer starts over with every entry.
    fill(&mut writer, b"<x/>");
    writer.write(4);
    assert_eq!(finish(&mut writer), "<x/>");
}

/// Enough rows for many deflate blocks, whose cells repeat their neighbours or do not.
#[test]
fn packs_long_sheets() {
    const ROWS: usize = 40_000;
    const BATCH: usize = 1000;
    let number = |row: usize| (row * 7919 % 10_007) as f64 / 8.0;
    let path = |row: usize| format!("/orders/{}/items/{}", row * 31 % 977, row / 50);

    let mut writer = XlsxWriter::new();
    writer.begin_rows(1, false);
    writer.number_column(1);
    writer.number_column(0);
    writer.text_column(2);
    let mut expected = String::new();
    for first in (0..ROWS).step_by(BATCH) {
        let rows = first..first + BATCH;
        let cells: Vec<f64> = rows
            .clone()
            .flat_map(|row| [(row / 9) as f64, number(row)])
            .collect();
        let text: String = rows.clone().map(|row| path(row) + "\0").collect();
        write_rows(&mut writer, BATCH, &cells, &text);
        for row in rows {
            let at = row + 1;
            expected.push_str(&format!(
                r#"<row r="{at}"><c r="A{at}" s="1"><v>{}</v></c><c r="B{at}"><v>{}</v></c><c r="C{at}" s="2" t="inlineStr"><is><t>{}</t></is></c></row>"#,
                row / 9,
                number(row),
                path(row)
            ));
        }
    }
    let written = finish(&mut writer);
    let differs = written
        .bytes()
        .zip(expected.bytes())
        .position(|(a, b)| a != b);
    assert!(differs.is_none(), "at {differs:?}");
    assert_eq!(written.len(), expected.len());
}

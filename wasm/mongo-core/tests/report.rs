//! Reports on small made-up logs.

use mongo_core::{Engine, Filters, detail, log_line, report};

fn line(second: u32, component: &str, id: u32, message: &str, attributes: &str) -> String {
    let (day, hour, minute) = (5 + second / 86_400, second / 3600 % 24, second / 60 % 60);
    format!(
        r#"{{"t":{{"$date":"2026-01-{day:02}T{hour:02}:{minute:02}:{:02}.000+00:00"}},"s":"I",  "c":"{component}", "id":{id},   "ctx":"conn{}","msg":"{message}","attr":{{{attributes}}}}}"#,
        second % 60,
        second % 7
    )
}

fn query(second: u32, collection: &str, filter: &str, plan: &str, ms: u32) -> String {
    let attributes = format!(
        r#""type":"command","ns":"shop.{collection}","command":{{"find":"{collection}","filter":{filter},"$db":"shop"}},"planSummary":"{plan}","keysExamined":0,"docsExamined":{},"nreturned":2,"reslen":90,"remote":"192.0.2.{}:4000","durationMillis":{ms}"#,
        ms * 10,
        second % 5
    );
    line(second, "COMMAND", 51803, "Slow query", &attributes)
}

/// Slow queries of several days among connections, logins and lines that are not JSON.
fn log() -> String {
    let mut log = String::new();
    for number in 0..2000u32 {
        let second = number * 120;
        let remote = format!(r#""remote":"192.0.2.{}:4000""#, second % 5);
        let line = match number % 8 {
            0 => line(second, "NETWORK", 22943, "Connection accepted", &remote),
            1 => line(
                second,
                "ACCESS",
                5_286_306,
                "Successfully authenticated",
                &format!(
                    r#""client":"192.0.2.1:4000","user":"app{}","db":"admin""#,
                    number % 3
                ),
            ),
            2 => format!("not JSON {number}"),
            3 => query(
                second,
                "users",
                r#"{"name":{"$regex":"a"}}"#,
                "COLLSCAN",
                100 + number,
            ),
            _ => query(
                second,
                "orders",
                &format!(r#"{{"owner":{number}}}"#),
                "IXSCAN { owner: 1 }",
                100 + number * 7 % 900,
            ),
        };
        log.push_str(&line);
        log.push('\n');
    }
    log
}

fn filters(changes: &str) -> Filters {
    let defaults = [
        r#""operation":"all""#,
        r#""issue":"all""#,
        r#""minDurationMs":0"#,
        r#""collection":"all""#,
        r#""search":"""#,
        r#""user":"all""#,
        r#""client":"all""#,
        r#""date":"all""#,
        r#""order":"duration""#,
    ];
    let name = |field: &str| field.split(':').next().unwrap_or_default().to_owned();
    let fields = defaults.iter().map(|&default| {
        let change = changes
            .split(',')
            .find(|change| name(change) == name(default));
        change.unwrap_or(default)
    });
    json_core::parse(&format!("{{{}}}", fields.collect::<Vec<_>>().join(","))).unwrap()
}

fn engine_of(lines: &str, bytes: usize) -> Engine {
    let mut engine = Engine::default();
    for piece in lines.as_bytes().chunks(bytes) {
        engine.feed(piece);
    }
    engine.end_log();
    engine
}

#[test]
fn any_split_gives_the_same_report() {
    let log = log();
    let whole = engine_of(&log, log.len());
    let pieces = engine_of(&log, 13);
    let cuts = [log.len() / 7, log.len() / 2].map(|at| at + log[at..].find('\n').unwrap() + 1);
    let mut several = Engine::default();
    for part in [&log[..cuts[0]], &log[cuts[0]..cuts[1]], &log[cuts[1]..]] {
        // As a worker sends it to the one that keeps the lines.
        let part = engine_of(part.trim_end(), 4096).encode();
        several.merge(wire_core::decode(&part).unwrap());
    }
    for changes in [
        "",
        r#""issue":"collscan""#,
        r#""collection":"shop.orders","order":"docs""#,
        r#""minDurationMs":500"#,
        r#""client":"192.0.2.1""#,
    ] {
        let filters = filters(changes);
        let expected = report(&whole, &filters);
        assert!(
            expected == report(&pieces, &filters),
            "{changes}, in pieces"
        );
        let merged = report(&several, &filters);
        assert!(expected == merged, "{changes}\n{expected}\n{merged}");
    }
}

#[test]
fn reports_what_the_lines_say() {
    let slowest = query(7200, "users", r#"{"name":"b"}"#, "COLLSCAN", 3000);
    let log = [
        query(60, "users", r#"{"name":"a"}"#, "COLLSCAN", 1000),
        "not JSON".into(),
        slowest.clone(),
        query(
            90_000,
            "orders",
            r#"{"owner":1}"#,
            "IXSCAN { owner: 1 }",
            200,
        ),
    ]
    .join("\n");
    let engine = engine_of(&log, log.len());
    let has = |report: &str, part: &str| assert!(report.contains(part), "{part} in {report}");

    let all = report(&engine, &filters(""));
    has(&all, r#""totalLines":4"#);
    has(&all, r#""count":3"#);
    has(&all, r#""collscans":2"#);
    has(&all, r#""totalMs":4200"#);
    has(&all, r#""collections":["shop.orders","shop.users"]"#);
    // Both queries on users ask for the same with another value.
    has(&all, "shop.users");
    assert!(!all.contains(r#""b""#), "a value of a query in {all}");

    let scans = report(&engine, &filters(r#""issue":"collscan""#));
    has(&scans, r#""totalMs":4000"#);

    let users = detail(&engine, &filters(""), "collection", "shop.users");
    has(&users, r#""count":2"#);
    // The slowest query is the third line, and the second one that was slow.
    has(
        &log_line(&engine, "query", 1),
        &slowest[1..60].replace('"', "\\\""),
    );
}

//! Reports on small made-up logs.

use pm2_core::{EndpointQuery, Endpoints, Engine, Filters, Reporter};

/// Requests with whole durations, so that sums are the same in any order.
fn log() -> String {
    let mut log = String::from("not a request\n");
    for number in 0..3000u32 {
        let (day, hour) = (5 + number / 1200, number / 50 % 24);
        let stamp = format!("2026-01-{day:02}T{hour:02}:{:02}:00: ", number % 60);
        let duration = number * 7919 % 5000;
        let line = match number % 11 {
            0 => format!("{stamp}[cron] start job{}", number % 3),
            1 => format!("{stamp}[cron] done job{} {duration}ms", number % 3),
            2 => format!("GET /undated/{number} 200 {duration}.0 ms - 5"),
            3 => format!("{stamp}something else {number}"),
            4 => format!(
                "{stamp}POST /orders/{number}?page={} 500 {duration}.0 ms - 5",
                number % 7
            ),
            5 => format!("{stamp}PUT /broken-\u{fffd} 404 0.0 ms - 5"),
            _ => format!(
                "{stamp}GET /users/{}/posts 200 {duration}.0 ms - 5",
                number % 400
            ),
        };
        log.push_str(&line);
        log.push('\n');
    }
    log
}

fn filters(changes: &str) -> String {
    let defaults = [
        r#""normalizeMode":"collapseIds""#,
        r#""statusFamily":"all""#,
        r#""minMs":0"#,
        r#""dateFilter":"all""#,
        r#""cronQuery":"""#,
        r#""cronMinMs":0"#,
        r#""cronShowFailedOnly":false"#,
    ];
    let name = |field: &str| field.split(':').next().unwrap_or_default().to_owned();
    let fields = defaults.iter().map(|&default| {
        let change = changes
            .split(',')
            .find(|change| name(change) == name(default));
        change.unwrap_or(default)
    });
    format!("{{{}}}", fields.collect::<Vec<_>>().join(","))
}

const FILTERS: [&str; 7] = [
    "",
    r#""normalizeMode":"exact""#,
    r#""normalizeMode":"stripQuery","statusFamily":"5xx""#,
    r#""minMs":2500"#,
    r#""dateFilter":"2026-01-06""#,
    r#""dateFilter":"2026-02-01""#,
    r#""cronQuery":"job1","cronMinMs":900"#,
];

/// Every answer on the lines of `parts`, each of which `feed` gives to an engine of its own.
fn answers(parts: &[&str], feed: impl Fn(&mut Engine, &str)) -> Vec<Vec<u8>> {
    let mut engines: Vec<Engine> = parts.iter().map(|_| Engine::default()).collect();
    let mut reporter = Reporter::default();
    for (engine, part) in engines.iter_mut().zip(parts) {
        feed(engine, part);
        engine.end_log();
        reporter.add(vec![engine.overview()], vec![engine.take_events()]);
    }
    let mut answers = Vec::new();
    for changes in FILTERS {
        let filters = filters(changes);
        let parsed: Filters = json_core::parse(&filters).unwrap();
        let ask = |engine: &mut Engine| engine.endpoints(&parsed);
        let endpoints: Vec<Endpoints> = engines.iter_mut().map(ask).collect();
        answers.push(reporter.report(&endpoints, &parsed));

        let query = format!(r#"{{"filters":{filters},"method":"GET","path":"/users/:id/posts"}}"#);
        let query: EndpointQuery = json_core::parse(&query).unwrap();
        let hours = engines
            .iter_mut()
            .map(|engine| engine.endpoint_hours(&query));
        let timeline = pm2_core::endpoint_timeline(hours.collect());
        answers.push(json_core::to_string(&timeline).into_bytes());
        let details = engines
            .iter_mut()
            .map(|engine| engine.endpoint_detail(&query));
        answers.push(pm2_core::endpoint_detail(&details.collect::<Vec<_>>()));
    }
    answers
}

fn text(answer: &[u8]) -> String {
    String::from_utf8_lossy(answer).into_owned()
}

#[test]
fn any_split_gives_the_same_report() {
    let log = log();
    let whole = answers(&[&log], |engine, lines| engine.feed(lines.as_bytes()));
    let bytewise = answers(&[&log], |engine, lines| {
        for bytes in lines.as_bytes().chunks(13) {
            engine.feed(bytes);
        }
    });
    let cuts = [log.len() / 7, log.len() / 2].map(|at| at + log[at..].find('\n').unwrap() + 1);
    let parts = [&log[..cuts[0]], &log[cuts[0]..cuts[1]], &log[cuts[1]..]];
    let several = answers(&parts, |engine, lines| {
        // Settles between the parts of a log.
        let middle = lines.len() / 2 + lines[lines.len() / 2..].find('\n').unwrap() + 1;
        engine.feed(&lines.as_bytes()[..middle]);
        engine.end_log();
        engine.feed(lines[middle..].trim_end().as_bytes());
    });
    for (index, whole) in whole.iter().enumerate() {
        assert!(*whole == bytewise[index], "answer {index}, fed in pieces");
        let several = &several[index];
        assert!(
            whole == several,
            "{index}\n{}\n{}",
            text(whole),
            text(several)
        );
    }
}

#[test]
fn reports_what_the_lines_say() {
    let log = "\
2026-01-05T10:00:00: GET /users/17 200 10.000 ms - 5
2026-01-05T10:59:59: GET /users/18?full=1 404 30.000 ms - 5
2026-01-06T23:00:00: POST /users 500 4000.000 ms - 5
what is this
2026-01-06T23:00:01: [cron] start backup
2026-01-06T23:00:03: [cron] done backup";
    let report = |changes: &str| {
        let mut engine = Engine::default();
        engine.feed(log.as_bytes());
        engine.end_log();
        let mut reporter = Reporter::default();
        reporter.add(vec![engine.overview()], vec![engine.take_events()]);
        let filters: Filters = json_core::parse(&filters(changes)).unwrap();
        text(&reporter.report(&[engine.endpoints(&filters)], &filters))
    };
    let has = |report: &str, part: &str| assert!(report.contains(part), "{part} in {report}");

    let all = report("");
    has(
        &all,
        r#""summary":{"matched":3,"unmatched":1,"max":4000,"avg":1346.6666666666667,"#,
    );
    has(&all, r#""errors":2,"slow":1}"#);
    has(
        &all,
        r#""methods":["GET","POST"],"unmatchedSample":["what is this"],"unmatchedCount":1"#,
    );
    has(&all, r#""dates":["2026-01-05","2026-01-06"]"#);
    has(
        &all,
        r#""name":"backup","runs":1,"starts":1,"fails":0,"avgMs":2000"#,
    );
    has(
        &all,
        r#""hour":10,"label":"10:00","count":2,"errorCount":1,"avgMs":20,"#,
    );
    has(&all, "/users/:id\n");
    assert!(!all.contains("/users/17"));

    let exact = report(r#""normalizeMode":"exact","statusFamily":"4xx""#);
    has(&exact, "/users/18?full=1\n");
    assert!(!exact.contains("/users/17\n") && !exact.contains("/users\n"));

    let day = report(r#""dateFilter":"2026-01-06""#);
    has(
        &day,
        r#""summary":{"matched":1,"unmatched":0,"max":4000,"avg":4000,"#,
    );
    has(&day, "/users\n");
    assert!(!day.contains("/users/:id"));
}

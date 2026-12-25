//! The commands that the page calls through `src/services/desktop.ts`. They work without a window,
//! which `examples/headless.rs` uses to test them.

use std::sync::Arc;

use json_core::{camel_case, from_json, Json, Object, ToJson};

use crate::kind::LogKind;
use crate::{import, mongo, nginx, pm2, AppState};

struct Inner {
    state: AppState,
    post: Box<dyn Fn(String) + Send + Sync>,
}

/// What is loaded, and the way to the page. Copies share both.
#[derive(Clone)]
pub struct App(Arc<Inner>);

/// Sent by `src/services/desktop.ts`.
pub struct Request {
    pub(crate) id: u64,
    pub(crate) cmd: String,
    pub(crate) args: Object,
}
from_json!(Request { id, cmd, args });

/// Calls the function a request names, passing its JSON arguments by (camelCase) name.
macro_rules! commands {
    ($app:ident, $request:ident; $($name:literal => $command:path { $($arg:ident: $ty:ty),* })*) => {
        let mut args = $request.args;
        match $request.cmd.as_str() {
            $($name => {
                let run = |_args: &mut Object| $command($(_args.take::<$ty>(camel_case!($arg))?,)* $app);
                $app.reply($request.id, run(&mut args))
            })*
            other => $app.reply($request.id, Err::<(), _>(format!("unknown command: {other}"))),
        }
    };
}

impl App {
    /// `post` gives the page a message as JSON, from any thread.
    pub fn new(post: impl Fn(String) + Send + Sync + 'static) -> Self {
        Self(Arc::new(Inner {
            state: AppState::default(),
            post: Box::new(post),
        }))
    }

    /// Runs a command and posts its result.
    pub fn run(&self, request: Request) {
        commands! { self, request;
            "import_files" => import::import_files { paths: Vec<String>, append: bool, filters: import::Filters }
            "import_text" => import::import_text { kind: LogKind, text: String, filters: import::Filters }
            "cancel_import" => import::cancel {}
            "clear" => import::clear { kind: LogKind }
            "reaggregate_pm2" => pm2::reaggregate { options: pm2::Filters }
            "pm2_endpoint_timeline" => pm2::endpoint_timeline { options: pm2::Filters, method: String, path: String }
            "pm2_endpoint_detail" => pm2::endpoint_detail { options: pm2::Filters, method: String, path: String }
            "reaggregate_mongo" => mongo::reaggregate { options: mongo::Filters }
            "mongo_detail" => mongo::detail { options: mongo::Filters, kind: String, key: String }
            "mongo_log_line" => mongo::log_line { kind: String, index: u32 }
            "mongo_user_log" => mongo::user_log { options: mongo::Filters, query: mongo::LogQuery }
            "reaggregate_nginx" => nginx::reaggregate { options: nginx_core::Filters }
        }
    }

    pub(crate) fn state(&self) -> &AppState {
        &self.0.state
    }

    pub(crate) fn emit(&self, event: &str, payload: impl ToJson) {
        self.post(|json| {
            json.key("event").value(event);
            json.key("payload").value(payload);
        });
    }

    pub(crate) fn reply(&self, id: u64, result: Result<impl ToJson, String>) {
        self.post(|json| {
            json.key("id").value(id);
            json.key("ok").value(result.is_ok()).key("value");
            match &result {
                Ok(value) => json.value(value),
                Err(error) => json.value(error),
            };
        });
    }

    fn post(&self, message: impl FnOnce(&mut Json)) {
        let mut json = Json::default();
        json.object(message);
        (self.0.post)(json.finish());
    }
}

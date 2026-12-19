// One reusable JS context per blocking worker. The only executable input is
// the immutable rules bundle embedded at compile time. Calls exchange JSON.
use anyhow::{Result, anyhow};
use rquickjs::{Context, Function, Runtime};
use serde_json::Value;
use std::cell::OnceCell;

thread_local! {
    static ENGINE: OnceCell<Context> = const { OnceCell::new() };
}

fn context() -> Result<Context> {
    let rt = Runtime::new()?;
    rt.set_memory_limit(64 << 20);
    rt.set_max_stack_size(1024 * 1024);
    let ctx = Context::full(&rt)?;
    ctx.with(|js| js.eval::<(), _>(include_str!("../generated/rules.js")))?;
    Ok(ctx)
}

pub fn call(op: &str, input: Value) -> Result<Value> {
    ENGINE.with(|cell| {
        if cell.get().is_none() {
            let _ = cell.set(context()?);
        }
        cell.get().unwrap().with(|js| {
            let rules: rquickjs::Object = js.globals().get("RoomRules")?;
            let dispatch: Function = rules.get("dispatch")?;
            let output: String = dispatch.call((op, input.to_string())).map_err(|_| {
                // Do not log private state or user payloads.
                let _ = js.catch();
                anyhow!("rule operation failed: {op}")
            })?;
            Ok(serde_json::from_str(&output)?)
        })
    })
}

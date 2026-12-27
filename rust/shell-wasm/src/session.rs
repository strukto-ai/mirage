//! The session engine for the TypeScript host, as `rust/python/src/session.rs`
//! is for Python: shells and the tasks running on them, each held here under
//! a handle, expanding the trees `mirage_rs_shell_parse` keeps. Every call is
//! one request, a list naming its target and operation then the arguments,
//! and one reply, in `mirage_rs::workspace::executor::codec`'s layout.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use mirage_rs::workspace::executor::builtin::{self, Unsetting};
use mirage_rs::workspace::executor::codec::{Args, Item, one};
use mirage_rs::workspace::executor::control::{self, Arm, Construct, FilterStream, Ran, Slot};
use mirage_rs::workspace::executor::declare::{Declaration, Marking, Operand};
use mirage_rs::workspace::executor::host::{self, Held};
use mirage_rs::workspace::executor::job::{Job, Step};
use mirage_rs::workspace::executor::shell::{Frame, Shell as Inner};
use mirage_rs::workspace::executor::write::Fault;
use mirage_rs::workspace::executor::{listing, quote};
use mirage_rs::workspace::expand::Substitution;
use mirage_rs::workspace::expand::arith;
use mirage_rs::workspace::session::task::{self, Answer, Ask, Ended, Expanded, Mode, Task, Write};
use mirage_rs::workspace::session::{self, Assigned, Indexed, Kind, Managed, Store, Value, Var};

use mirage_rs::shell::printer::{self, LiveMode, SlotWhitespace};

use crate::{ARGS, clear_scratch, shell_tree};

#[link(wasm_import_module = "mirage")]
unsafe extern "C" {
    /// The id the host's source `source` hands out next, which a fresh
    /// `$RANDOM` generator seeds from.
    fn mirage_ids(source: u32) -> u32;
    /// No shell draws from `source` any more.
    fn mirage_ids_release(source: u32);
}

type Reply = Result<Item, String>;

/// Declaration operands: a word, or `[name, append, items]`.
fn operands_in(operands: Vec<Item>) -> Result<Vec<Operand>, String> {
    operands
        .into_iter()
        .map(|operand| match operand {
            Item::List(parts) | Item::Tuple(parts) => {
                let mut parts = Args::new(parts);
                Ok(Operand::Literal {
                    name: parts.string()?,
                    append: parts.flag()?,
                    items: words(parts.list()?)?,
                })
            }
            word => Ok(Operand::Word(one(word, Args::bytes)?)),
        })
        .collect()
}

fn words(items: Vec<Item>) -> Result<Vec<Vec<u8>>, String> {
    items
        .into_iter()
        .map(|item| one(item, Args::bytes))
        .collect()
}

fn strings(items: Vec<Item>) -> Result<Vec<String>, String> {
    items
        .into_iter()
        .map(|item| one(item, Args::string))
        .collect()
}

fn running() -> String {
    "the shell is running a task".to_owned()
}

/// A host id source, released when the last shell drawing from it goes.
struct Source(u32);

impl Drop for Source {
    fn drop(&mut self) {
        // SAFETY: the host's import takes a plain number.
        unsafe { mirage_ids_release(self.0) }
    }
}

fn ids(source: u32) -> session::Ids {
    let source = Source(source);
    Arc::new(move || {
        // The whole guard, not just its number: a closure capturing
        // `source.0` alone drops the guard here and releases the source.
        let held = &source;
        // SAFETY: the host's import takes a plain number and returns one.
        unsafe { mirage_ids(held.0) }
    })
}

struct Shell(Held);

impl Shell {
    fn shell(&self) -> Result<&Inner, String> {
        self.0.shell().ok_or_else(running)
    }

    fn shell_mut(&mut self) -> Result<&mut Inner, String> {
        self.0.shell_mut().ok_or_else(running)
    }

    fn store(&self) -> Result<&Store, String> {
        Ok(&self.shell()?.vars)
    }

    fn store_mut(&mut self) -> Result<&mut Store, String> {
        Ok(&mut self.shell_mut()?.vars)
    }
}

/// A running expansion and the shell it gives back when it ends.
struct Owned {
    job: Job,
    owner: u32,
}

#[derive(Default)]
struct Engine {
    shells: HashMap<u32, Shell>,
    jobs: HashMap<u32, Owned>,
    next: u32,
    out: Vec<u8>,
}

impl Engine {
    fn handle(&mut self) -> u32 {
        self.next = self.next.wrapping_add(1).max(1);
        while self.shells.contains_key(&self.next) || self.jobs.contains_key(&self.next) {
            self.next = self.next.wrapping_add(1).max(1);
        }
        self.next
    }

    fn adopt(&mut self, inner: Inner) -> u32 {
        let handle = self.handle();
        self.shells.insert(handle, Shell(Held::new(inner)));
        handle
    }

    fn shell(&mut self, handle: u32) -> Result<&mut Shell, String> {
        self.shells
            .get_mut(&handle)
            .ok_or_else(|| format!("no shell {handle}"))
    }

    fn job(&mut self, handle: u32) -> Result<&mut Owned, String> {
        self.jobs
            .get_mut(&handle)
            .ok_or_else(|| format!("no task {handle}"))
    }

    /// Hand a shell to an expansion and run it to its first request or its
    /// end: the task's handle and where it stopped.
    fn start(&mut self, owner: u32, run: impl FnOnce(Inner) -> Task<Ended<Expanded>>) -> Reply {
        let shell = self.shell(owner)?;
        let inner = shell.0.take().ok_or_else(running)?;
        let (job, step) = Job::start(run(inner));
        let handle = self.handle();
        self.jobs.insert(handle, Owned { job, owner });
        Ok(Item::list([Item::int(handle), self.land(handle, step)]))
    }

    /// Where a run stopped, as the host reads it: `["ask", request]`, or
    /// `["done", result, diagnostics, more]` with the shell back with its
    /// owner and the task gone unless slices of its fields are left.
    fn land(&mut self, handle: u32, step: Step) -> Item {
        let ended = match step {
            Step::Asked(ask) => return Item::list([Item::text("ask"), ask_out(self, ask)]),
            Step::Ended(ended) => ended,
        };
        let result = host::result_out(&ended.result);
        let more = self.jobs.get(&handle).is_some_and(|owned| owned.job.more());
        if let Some(owned) = self.jobs.get(&handle) {
            let owner = owned.owner;
            if let Some(shell) = self.shells.get_mut(&owner) {
                shell.0.give_back(ended.shell);
            }
        }
        if !more {
            self.jobs.remove(&handle);
        }
        Item::list([
            Item::text("done"),
            result,
            host::diagnostics_out(&ended.diagnostics),
            Item::Bool(more),
        ])
    }

    /// Run a write on a shell at once: `[result, diagnostics]`.
    fn write(&mut self, owner: u32, write: Write, warns: bool) -> Reply {
        let shell = self.shell(owner)?.shell_mut()?;
        let (result, diagnostics) = task::write(shell, write, warns);
        Ok(Item::list([
            host::wrote_out(&result),
            host::diagnostics_out(&diagnostics),
        ]))
    }
}

thread_local! {
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::default());
}

/// A value from the host: text, or a map, an associative array's when
/// `assoc`, an indexed one's otherwise.
fn value_in(item: Item, assoc: bool) -> Result<Value, String> {
    let pairs = match item {
        Item::Map(pairs) => pairs,
        other => return one(other, Args::bytes).map(Value::Scalar),
    };
    if assoc {
        let entries = pairs
            .into_iter()
            .map(|(key, element)| Ok((one(key, Args::bytes)?, one(element, Args::bytes)?)))
            .collect::<Result<Vec<_>, String>>()?;
        return Ok(Value::Assoc(Box::new(entries.into_iter().collect())));
    }
    let mut array = Indexed::default();
    for (index, element) in pairs {
        array.set(one(index, Args::int)?, one(element, Args::bytes)?);
    }
    Ok(Value::Indexed(array))
}

fn record_in(item: Item) -> Result<Var, String> {
    let mut fields = Args::new(one(item, Args::list)?);
    let value = fields.maybe()?;
    let cluster = fields.string()?;
    let managed = match fields.maybe()? {
        None => None,
        Some(item) => {
            let mut pointer = Args::new(one(item, Args::list)?);
            Some(Box::new(Managed {
                source: pointer.string()?,
                reference: pointer.string()?,
                key: pointer.string()?,
                eager: pointer.flag()?,
            }))
        }
    };
    let value = value
        .map(|value| value_in(value, cluster.starts_with('A')))
        .transpose()?;
    Ok(Var {
        value,
        attrs: session::attrs_of(&cluster),
        managed,
    })
}

fn flags_in(item: Item) -> Result<HashMap<String, bool>, String> {
    let Item::Map(pairs) = item else {
        return Err("a request expected a map".to_owned());
    };
    pairs
        .into_iter()
        .map(|(name, on)| Ok((one(name, Args::string)?, one(on, Args::flag)?)))
        .collect()
}

fn size(value: i64) -> Result<usize, String> {
    usize::try_from(value).map_err(|_| "a size is out of range".to_owned())
}

fn status(value: i64) -> Result<i32, String> {
    i32::try_from(value).map_err(|_| "a status is out of range".to_owned())
}

fn id(value: i64) -> Result<u32, String> {
    u32::try_from(value).map_err(|_| "an id is out of range".to_owned())
}

fn optional_size(item: Option<Item>) -> Result<Option<usize>, String> {
    item.map(|item| one(item, Args::int).and_then(size))
        .transpose()
}

/// A byte cap a workspace sets (`max_env`, the room left under
/// `max_memory`), None for no cap. A cap past what this module's address
/// space can hold bounds nothing it could build, so it stands as the
/// largest one there is rather than refusing the operation.
fn optional_cap(item: Option<Item>) -> Result<Option<usize>, String> {
    item.map(|item| {
        let value = one(item, Args::int)?;
        if value < 0 {
            return Err("a size is out of range".to_owned());
        }
        Ok(usize::try_from(value).unwrap_or(usize::MAX))
    })
    .transpose()
}

fn letter(item: Option<Item>) -> Result<Option<u8>, String> {
    Ok(item
        .map(|item| one(item, Args::string))
        .transpose()?
        .map(|letter| session::attrs_of(&letter)))
}

/// One operation on a shell, the handle its first argument.
/// The items of a list argument, read in order.
fn spread(item: Item) -> Result<Args, String> {
    one(item, Args::list).map(Args::new)
}

fn sizes(items: Vec<Item>) -> Result<Vec<usize>, String> {
    items
        .into_iter()
        .map(|item| one(item, |arg| size(arg.int()?)))
        .collect()
}

fn spread_list(item: Item) -> Result<Vec<Item>, String> {
    one(item, Args::list)
}

fn maybe_tree(args: &mut Args) -> Result<Option<u32>, String> {
    args.maybe()?
        .map(|item| one(item, Args::handle))
        .transpose()
}

/// One expression of a C-style `for`: its nodes and the node after them.
fn slot_in(item: Item) -> Result<Option<Slot>, String> {
    if matches!(item, Item::Nil) {
        return Ok(None);
    }
    let mut slot = spread(item)?;
    Ok(Some(Slot {
        parts: sizes(slot.list()?)?,
        closer: optional_size(slot.maybe()?)?,
    }))
}

/// Start a compound command on the shell, over the tree its nodes are in.
fn start_control(
    engine: &mut Engine,
    handle: u32,
    tree: Option<u32>,
    construct: Construct,
    statements: StatementLists,
) -> Reply {
    let tree = match tree {
        Some(tree) => shell_tree(tree).ok_or_else(|| format!("no tree {tree}"))?,
        None => Arc::new(mirage_rs::shell::parse::parse(b"")),
    };
    engine.start(handle, |inner| {
        task::control(inner, tree, construct, statements)
    })
}

type StatementLists = Vec<Option<Vec<(usize, usize)>>>;

/// Each list's statements by node, nil for one that was not parsed.
fn statements_in(items: Vec<Item>) -> Result<StatementLists, String> {
    items
        .into_iter()
        .map(|item| {
            if matches!(item, Item::Nil) {
                Ok(None)
            } else {
                spread_list(item)?
                    .into_iter()
                    .map(|pair| {
                        let mut pair = spread(pair)?;
                        Ok((size(pair.int()?)?, size(pair.int()?)?))
                    })
                    .collect::<Result<Vec<_>, String>>()
                    .map(Some)
            }
        })
        .collect()
}

type AliasPair = (Vec<u8>, Vec<u8>);

fn alias_pairs(args: &mut Args) -> Result<Vec<AliasPair>, String> {
    args.list()?
        .into_iter()
        .map(|item| {
            let mut pair = spread(item)?;
            Ok((pair.bytes()?, pair.bytes()?))
        })
        .collect()
}

fn shell_call(engine: &mut Engine, op: &str, args: &mut Args) -> Reply {
    if op == "print_function" {
        let name = args.bytes()?;
        let source = args.bytes()?;
        let aliases = alias_pairs(args)?;
        return printer::stored_function(&name, &source, &aliases, SlotWhitespace::JavaScript)
            .map(Item::Raw)
            .map_err(|error| error.to_string());
    }
    if op == "print_parsed_function" {
        let name = args.bytes()?;
        let handle = args.handle()?;
        let node = size(args.int()?)?;
        let aliases = alias_pairs(args)?;
        let tree = shell_tree(handle).ok_or_else(|| format!("no tree {handle}"))?;
        return printer::parsed_function(&name, &tree, node, &aliases, SlotWhitespace::JavaScript)
            .map(Item::Raw)
            .map_err(|error| error.to_string());
    }
    if op == "print_node" {
        let handle = args.handle()?;
        let node = size(args.int()?)?;
        let mode =
            LiveMode::try_from(args.string()?.as_str()).map_err(|error| error.to_string())?;
        let tree = shell_tree(handle).ok_or_else(|| format!("no tree {handle}"))?;
        return printer::live(&tree, node, mode, SlotWhitespace::JavaScript)
            .map(Item::Raw)
            .map_err(|error| error.to_string());
    }
    if op == "print_job" {
        let handle = args.handle()?;
        let node = size(args.int()?)?;
        let tree = shell_tree(handle).ok_or_else(|| format!("no tree {handle}"))?;
        let stages = printer::job(&tree, node, SlotWhitespace::JavaScript)
            .map_err(|error| error.to_string())?;
        return Ok(Item::list(stages.into_iter().map(Item::Raw)));
    }
    if op == "read_fields" {
        let text = args.bytes()?;
        let ifs = args.bytes()?;
        let slots = size(args.int()?)?;
        let fields = builtin::read_fields(&text, &ifs, slots, args.flag()?);
        return Ok(Item::list(fields.iter().map(Item::text)));
    }
    if op == "read_text" {
        let text = args.bytes()?;
        return Ok(Item::text(builtin::read_text(&text, args.flag()?)));
    }
    if op == "read_counted" {
        let piece = args.bytes()?;
        let (count, escaped) = builtin::read_counted(&piece, args.flag()?);
        return Ok(Item::tuple([Item::int(count as i64), Item::Bool(escaped)]));
    }
    if op == "quick" {
        let tree = args.handle()?;
        let nodes = sizes(args.list()?)?;
        let functions = args
            .list()?
            .into_iter()
            .map(|item| {
                let mut pair = spread(item)?;
                Ok((pair.bytes()?, pair.bytes()?))
            })
            .collect::<Result<Vec<_>, String>>()?;
        let options = flags_in(args.item()?)?;
        let err_trap = args.flag()?;
        let tree = shell_tree(tree).ok_or_else(|| format!("no tree {tree}"))?;
        let option = |name: &str| options.get(name).copied().unwrap_or(false);
        return Ok(Item::Bool(control::quick(
            &tree, &nodes, &functions, option, err_trap,
        )));
    }
    if op == "new" {
        let source = args.handle()?;
        return Ok(Item::int(engine.adopt(Inner::new(Store::new(ids(source))))));
    }
    let handle = args.handle()?;
    match op {
        "drop" => {
            engine.shells.remove(&handle);
            return Ok(Item::Nil);
        }
        "fork" => {
            let shell = engine.shell(handle)?.shell()?;
            let mut forked = shell.clone();
            forked.vars = shell.vars.fork();
            return Ok(Item::int(engine.adopt(forked)));
        }
        "subshell" => {
            let child = engine.shell(handle)?.shell()?.subshell();
            return Ok(Item::int(engine.adopt(child)));
        }
        "same_vars" => {
            let other = args.handle()?;
            let store = |handle| {
                engine
                    .shells
                    .get(&handle)
                    .ok_or_else(|| format!("no shell {handle}"))?
                    .store()
            };
            return Ok(Item::Bool(store(handle)?.same_records(store(other)?)));
        }
        "expand" => {
            let tree = args.handle()?;
            let node = size(args.int()?)?;
            let mode: Mode = args.string()?.parse()?;
            let tree = shell_tree(tree).ok_or_else(|| format!("no tree {tree}"))?;
            return engine.start(handle, |inner| task::expand(inner, tree, node, mode));
        }
        "declare" => {
            let declaration = Declaration {
                cmd: args.string()?,
                flags: args.bytes()?,
                plus: args.bytes()?,
                operands: operands_in(args.list()?)?,
                temporaries: strings(args.list()?)?,
                subscripts: args.flag()?,
            };
            return engine.start(handle, |inner| task::declare(inner, declaration));
        }
        "run_if" => {
            let branches = args
                .list()?
                .into_iter()
                .map(|item| {
                    let mut pair = spread(item)?;
                    Ok((size(pair.int()?)?, size(pair.int()?)?))
                })
                .collect::<Result<Vec<_>, String>>()?;
            let otherwise = size(args.int()?)?;
            let construct = Construct::If {
                branches,
                otherwise,
            };
            return start_control(engine, handle, None, construct, Vec::new());
        }
        "run_while" => {
            let construct = Construct::While {
                test: size(args.int()?)?,
                body: size(args.int()?)?,
                until: args.flag()?,
            };
            let tree = maybe_tree(args)?;
            let statements = statements_in(args.list()?)?;
            return start_control(engine, handle, tree, construct, statements);
        }
        "run_for" => {
            let construct = Construct::For {
                variable: args.string()?,
                values: words(args.list()?)?,
                head: args.bytes()?,
                body: size(args.int()?)?,
            };
            let tree = maybe_tree(args)?;
            let statements = statements_in(args.list()?)?;
            return start_control(engine, handle, tree, construct, statements);
        }
        "run_cfor" => {
            let tree = args
                .maybe()?
                .map(|item| one(item, Args::handle))
                .transpose()?;
            let mut slots = args.list()?.into_iter().map(slot_in);
            let slots = [
                slots.next().transpose()?.flatten(),
                slots.next().transpose()?.flatten(),
                slots.next().transpose()?.flatten(),
            ];
            let body = size(args.int()?)?;
            let statements = statements_in(args.list()?)?;
            return start_control(
                engine,
                handle,
                tree,
                Construct::CFor { slots, body },
                statements,
            );
        }
        "run_list" => {
            let tree = maybe_tree(args)?;
            let statements = statements_in(args.list()?)?;
            return start_control(
                engine,
                handle,
                tree,
                Construct::List { body: 0 },
                statements,
            );
        }
        "run_case" => {
            let tree = args
                .maybe()?
                .map(|item| one(item, Args::handle))
                .transpose()?;
            let word = args.bytes()?;
            let arms = args
                .list()?
                .into_iter()
                .map(|item| {
                    let mut arm = spread(item)?;
                    Ok(Arm {
                        patterns: sizes(arm.list()?)?,
                        body: size(arm.int()?)?,
                        fall: arm.string()?.parse()?,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            return start_control(
                engine,
                handle,
                tree,
                Construct::Case { word, arms },
                Vec::new(),
            );
        }
        "let_words" => {
            let words = words(args.list()?)?;
            return engine.start(handle, |inner| task::let_words(inner, words));
        }
        "unset_word" => {
            let unsetting = Unsetting {
                letters: args.bytes()?,
                word: args.bytes()?,
                function: args.flag()?,
                frozen: args.flag()?,
            };
            return engine.start(handle, |inner| task::unset_word(inner, unsetting));
        }
        "mark_names" => {
            let cmd = args.string()?;
            let attr = session::attrs_of(&args.string()?);
            let on = args.flag()?;
            let flags = args.bytes()?;
            let operands = operands_in(args.list()?)?;
            let temporaries = strings(args.list()?)?;
            let functions = args.flag()?;
            let marking = Marking {
                cmd,
                attr,
                on,
                flags,
                operands,
                temporaries,
            };
            return engine.start(handle, |inner| task::mark_names(inner, marking, functions));
        }
        "set" => {
            let name = args.string()?;
            let value = args.item()?;
            let assoc = args.flag()?;
            let follow_ref = args.flag()?;
            let assigned = match args.maybe()? {
                None => None,
                Some(keys) if assoc => Some(Assigned::Keys(
                    words(one(keys, Args::list)?)?.into_iter().collect(),
                )),
                Some(indexes) => Some(Assigned::Indexes(
                    one(indexes, Args::list)?
                        .into_iter()
                        .map(|index| one(index, Args::int))
                        .collect::<Result<_, String>>()?,
                )),
            };
            let added = args
                .maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?;
            let warns = args.flag()?;
            let write = Write::Set {
                name,
                value: value_in(value, assoc)?,
                follow_ref,
                assigned,
                added,
            };
            return engine.write(handle, write, warns);
        }
        "unset" => {
            let name = args.string()?;
            let follow_ref = args.flag()?;
            return engine.write(handle, Write::Unset { name, follow_ref }, true);
        }
        "mark" => {
            let name = args.string()?;
            let attr = letter(args.maybe()?)?;
            let on = args.flag()?;
            let follow_ref = args.flag()?;
            let write = Write::Mark {
                name,
                attr,
                on,
                follow_ref,
            };
            return engine.write(handle, write, true);
        }
        "plain_index" => {
            return Ok(Item::opt(arith::plain_decimal(&args.bytes()?), Item::Big));
        }
        "index" => {
            let subscript = args.bytes()?;
            return engine.write(handle, Write::Index { subscript }, true);
        }
        "is_set" => {
            let reference = args.bytes()?;
            let expanded = args.flag()?;
            let write = Write::IsSet {
                reference,
                expanded,
            };
            return engine.write(handle, write, true);
        }
        "element" => {
            let name = args.string()?;
            let subscript = args
                .maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?;
            let value = args.bytes()?;
            let append = args.flag()?;
            let warns = args.flag()?;
            let write = Write::Element {
                name,
                subscript,
                value,
                append,
            };
            return engine.write(handle, write, warns);
        }
        "push" => {
            let name = args.string()?;
            let words = words(args.list()?)?;
            return engine.write(handle, Write::Push { name, words }, true);
        }
        "unset_element" => {
            let name = args.string()?;
            let subscript = args.bytes()?;
            let every = args.flag()?;
            let write = Write::UnsetElement {
                name,
                subscript,
                every,
            };
            return engine.write(handle, write, true);
        }
        "arith" => {
            let text = args.bytes()?;
            let expand = args.flag()?;
            let write = Write::Arith { text, expand };
            return engine.write(handle, write, true);
        }
        "integer" => {
            let text = args.bytes()?;
            let added = args
                .maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?;
            return engine.write(handle, Write::Integer { text, added }, true);
        }
        _ => {}
    }
    let shell = engine.shell(handle)?;
    Ok(match op {
        "use_ids" => {
            let source = args.handle()?;
            shell.store_mut()?.set_ids(ids(source));
            Item::Nil
        }
        "get" => Item::opt(shell.store()?.record(&args.string()?), host::record_out),
        "visible" => Item::opt(shell.store()?.visible(&args.string()?), host::record_out),
        "place" => {
            let name = args.string()?;
            let var = args.maybe()?.map(record_in).transpose()?.map(Arc::new);
            Item::opt(shell.store_mut()?.place_written(&name, var), |old| {
                host::record_out(&old)
            })
        }
        "visible_names" => {
            let kind: Kind = args.string()?.parse()?;
            Item::list(
                shell
                    .store()?
                    .visible_names(kind)
                    .into_iter()
                    .map(Item::text),
            )
        }
        "kind" => Item::opt(
            shell
                .store()?
                .visible(&args.string()?)
                .and_then(|var| var.value.as_ref()),
            |value| Item::text(value.kind().name()),
        ),
        "indexed" => Item::opt(shell.shell()?.indexed(&args.string()?), |array| {
            host::value_out(&Value::Indexed(array.into_owned()))
        }),
        "names" => Item::list(shell.store()?.records().map(|(name, _)| Item::text(name))),
        "records" => Item::list(
            shell
                .store()?
                .records()
                .map(|(name, var)| Item::list([Item::text(name), host::record_out(var)])),
        ),
        "len" => Item::int(shell.store()?.records().count()),
        "take_dotglob" => Item::opt(shell.store_mut()?.take_dotglob(), Item::Bool),
        "take_path_written" => Item::Bool(shell.store_mut()?.take_path_written()),
        "stamp" => Item::int(shell.store()?.stamp()),
        "contains" => Item::Bool(shell.store()?.record(&args.string()?).is_some()),
        "held" => Item::int(shell.0.held()),
        "use_homes" => {
            let home = args.bytes()?;
            let names = words(args.list()?)?;
            let homes = words(args.list()?)?;
            shell
                .store_mut()?
                .set_homes(home, names.into_iter().zip(homes));
            Item::Nil
        }
        "hide" => {
            let names = strings(args.list()?)?;
            let patterns = strings(args.list()?)?;
            shell.store_mut()?.hide_vars(&names, &patterns);
            Item::Nil
        }
        "hidden" => Item::Bool(shell.store()?.hidden(&args.string()?)),
        "nameref_target" => Item::opt(shell.store()?.nameref_target(&args.string()?), Item::text),
        "deref" => Item::text(shell.store()?.deref(&args.string()?)),
        "shown" => Item::text(quote::shown(&args.bytes()?, shell.shell()?.utf8())),
        "target" => Item::text(shell.store()?.target(&args.string()?)),
        "is_readonly" => {
            let name = args.string()?;
            Item::Bool(shell.store()?.is_readonly(&name, args.flag()?))
        }
        "exported" => Item::list(
            shell
                .store()?
                .exported()
                .into_iter()
                .map(|(name, value)| Item::list([Item::text(name), Item::text(value)])),
        ),
        "seed" => {
            let name = args.string()?;
            let value = args.item()?;
            let value = value_in(value, args.flag()?)?;
            shell.store_mut()?.seed(&name, value);
            Item::Nil
        }
        "set_attr" => {
            let name = args.string()?;
            let attr = letter(args.maybe()?)?;
            shell.store_mut()?.set_attr(&name, attr, args.flag()?);
            Item::Nil
        }
        "unassigned" => {
            let name = args.string()?;
            shell
                .store_mut()?
                .set_attr(&name, Some(session::UNASSIGNED), true);
            Item::Nil
        }
        "is_unassigned" => Item::Bool(
            shell
                .store()?
                .record(&args.string()?)
                .is_some_and(|var| var.has(session::UNASSIGNED)),
        ),
        "declaration" => Item::opt(
            listing::declaration(shell.store_mut()?, &args.string()?),
            Item::text,
        ),
        "listing" => {
            let letters = args.string()?;
            let skip = strings(args.list()?)?;
            Item::list(
                listing::listing(shell.store()?, &letters, &skip)
                    .into_iter()
                    .map(Item::text),
            )
        }
        "assignments" => {
            let skip = strings(args.list()?)?;
            Item::list(
                listing::assignments(shell.store()?, &skip)
                    .into_iter()
                    .map(Item::text),
            )
        }
        "enter" => Item::opt(shell.store_mut()?.enter(), Item::int),
        "leave" => {
            let outer = optional_size(args.maybe()?)?;
            shell.store_mut()?.leave(outer);
            Item::Nil
        }
        "in_function" => Item::Bool(shell.store()?.in_function()),
        "is_local" => Item::Bool(shell.store()?.is_local(&args.string()?)),
        "locals" => Item::list(shell.store()?.locals().into_iter().map(Item::text)),
        "shadow" => {
            let name = args.string()?;
            shell.store_mut()?.shadow(&name, args.flag()?);
            Item::Nil
        }
        "open_temp" => Item::int(shell.store_mut()?.open_temp()),
        "save_temp" => {
            let index = size(args.int()?)?;
            shell.store_mut()?.save_temp(index, &args.string()?);
            Item::Nil
        }
        "close_temp" => {
            let index = size(args.int()?)?;
            shell.store_mut()?.close_temp(index);
            Item::Nil
        }
        "outlive_call" => {
            shell.store_mut()?.outlive_call(&args.string()?);
            Item::Nil
        }
        "in_call_env" => Item::Bool(shell.store()?.in_call_env(&args.string()?)),
        "reach_global" => {
            let names = strings(args.list()?)?;
            shell.store_mut()?.reach_global(&names);
            Item::Nil
        }
        "unreach" => {
            shell.store_mut()?.unreach();
            Item::Nil
        }
        "next_random" => host::random_out(&shell.store_mut()?.next_random()),
        "frame" => {
            let positional = args
                .maybe()?
                .map(|item| words(one(item, Args::list)?))
                .transpose()?;
            let calls = args
                .maybe()?
                .map(|item| {
                    one(item, Args::list)?
                        .into_iter()
                        .map(|call| words(one(call, Args::list)?))
                        .collect::<Result<Vec<_>, String>>()
                })
                .transpose()?;
            let status = status(args.int()?)?;
            let pid = id(args.int()?)?;
            let last_job = args
                .maybe()?
                .map(|item| one(item, Args::handle))
                .transpose()?;
            let argv0 = args.bytes()?;
            let options = flags_in(args.item()?)?;
            let shopts = flags_in(args.item()?)?;
            let env_limit = optional_cap(args.maybe()?)?;
            let outside = size(args.int()?)?;
            let pipe_status = args
                .list()?
                .into_iter()
                .map(|item| one(item, Args::int).map(|status| status as i32))
                .collect::<Result<Vec<_>, String>>()?;
            let function_names = args
                .maybe()?
                .map(|item| words(one(item, Args::list)?))
                .transpose()?;
            let call_lines = args
                .list()?
                .into_iter()
                .map(|item| size(one(item, Args::int)?))
                .collect::<Result<Vec<_>, String>>()?;
            let frame = Frame {
                positional,
                calls,
                status,
                pid,
                last_job,
                argv0,
                options,
                shopts,
                env_limit,
                outside,
                pipe_status,
                function_names,
                call_lines,
                source_files: words(args.list()?)?,
                paren: args.flag()?,
                memory_room: optional_cap(args.maybe()?)?,
                line: size(args.int()?)?,
                bash_pid: id(args.int()?)?,
                voice: args.bytes()?,
                err_trap: args.flag()?,
                clock: args.int()?,
                started: args.int()?,
                functions: words(args.list()?)?,
            };
            shell.shell_mut()?.apply(frame);
            Item::Nil
        }
        "conversion_scalar" => {
            host::conversion_out(&shell.store_mut()?.conversion_scalar(&args.string()?))
        }
        other => return Err(format!("no shell operation {other}")),
    })
}

/// A request about one command the construct runs itself, `tag` naming
/// which: the shell it lends, the command's name and words, and its
/// statement.
fn command_ask(
    engine: &mut Engine,
    tag: &str,
    shell: Inner,
    name: Vec<u8>,
    words: Vec<Vec<u8>>,
    node: Option<usize>,
) -> Item {
    Item::list([
        Item::text(tag),
        Item::int(engine.adopt(shell)),
        Item::text(name),
        Item::list(words.into_iter().map(Item::text)),
        Item::opt(node, Item::int),
    ])
}

/// A request a task waits on, as the host reads it.
fn ask_out(engine: &mut Engine, ask: Ask) -> Item {
    match ask {
        Ask::Substitute {
            shell,
            body,
            node,
            span,
            read,
        } => Item::list([
            Item::text("substitute"),
            Item::int(engine.adopt(shell)),
            Item::text(body),
            Item::int(node),
            Item::opt(span, |(start, end)| {
                Item::list([Item::int(start), Item::int(end)])
            }),
            Item::opt(read, |fields| host::fields_out(&fields)),
        ]),
        Ask::ProcessSubstitution { shell, node } => Item::list([
            Item::text("process"),
            Item::int(engine.adopt(shell)),
            Item::int(node),
        ]),
        Ask::Subscript { shell, text } => Item::list([
            Item::text("subscript"),
            Item::int(engine.adopt(shell)),
            Item::text(text),
        ]),
        Ask::Run { shell, run } => Item::list([
            Item::text("run"),
            Item::int(engine.adopt(shell)),
            Item::int(run.list),
            Item::Bool(run.test),
            Item::Bool(run.whole),
            Item::int(run.start),
            Item::opt(run.pending, |(status, piped)| {
                Item::list([
                    Item::int(status),
                    Item::opt(piped, |piped| Item::list(piped.into_iter().map(Item::int))),
                ])
            }),
            Item::Bool(run.framed),
            host::diagnostics_out(&run.said),
            Item::list(run.nodes.into_iter().map(Item::int)),
            Item::Raw(run.unread),
        ]),
        Ask::Admit {
            shell,
            name,
            words,
            node,
        } => command_ask(engine, "admit", shell, name, words, node),
        Ask::Call {
            shell,
            name,
            words,
            node,
        } => command_ask(engine, "call", shell, name, words, node),
        Ask::Stream {
            shell,
            name,
            words,
            node,
        } => command_ask(engine, "stream", shell, name, words, node),
        Ask::Filter { stream, input } => Item::list([
            Item::text("filter"),
            Item::text(stream.kind),
            Item::Raw(stream.config),
            Item::Bool(stream.requests),
            Item::Raw(input),
        ]),
        Ask::Read => Item::list([Item::text("read")]),
        Ask::Land { stdout, view } => Item::list([
            Item::text("land"),
            Item::int(engine.adopt(Inner::new(view))),
            Item::Raw(stdout),
        ]),
        Ask::Pause { view } => Item::list([
            Item::text("pause"),
            Item::int(engine.adopt(Inner::new(view))),
        ]),
    }
}

/// One operation on a task, the handle its first argument: an answer,
/// which runs the task to where it stops next, the next slice of its
/// fields, or dropping a task the host gives up on.
fn task_call(engine: &mut Engine, op: &str, args: &mut Args) -> Reply {
    let handle = args.handle()?;
    if op == "drop" {
        engine.jobs.remove(&handle);
        return Ok(Item::Nil);
    }
    if op == "slice" {
        let owned = engine.job(handle)?;
        let fields = host::fields_out(&owned.job.slice());
        let more = owned.job.more();
        if !more {
            engine.jobs.remove(&handle);
        }
        return Ok(Item::list([fields, Item::Bool(more)]));
    }
    let answer = match op {
        "answer_substituted" => Answer::Substituted {
            ran: Substitution {
                stdout: args.bytes()?,
                stderr: args.bytes()?,
                status: status(args.int()?)?,
            },
            now_us: args.int()?,
        },
        "answer_path" => Answer::Path(
            args.bytes()?,
            args.maybe()?
                .map(|item| one(item, Args::handle))
                .transpose()?,
        ),
        "answer_subscript" => {
            let text = args
                .maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?;
            let lent = args.handle()?;
            let mut shell = engine
                .shells
                .remove(&lent)
                .ok_or_else(|| format!("no shell {lent}"))?;
            let inner = shell.0.take().ok_or_else(running)?;
            Answer::Subscripted {
                shell: Box::new(inner),
                text,
            }
        }
        "answer_ran" => {
            let lent = args.handle()?;
            let mut shell = engine
                .shells
                .remove(&lent)
                .ok_or_else(|| format!("no shell {lent}"))?;
            let inner = shell.0.take().ok_or_else(running)?;
            let status = status(args.int()?)?;
            let unwound = host::unwound_in(&args.string()?, id(args.int()?)?)?;
            Answer::Ran {
                shell: Box::new(inner),
                ran: Ran {
                    status,
                    unwound,
                    exiting: args.flag()?,
                },
            }
        }
        "answer_admitted" => {
            let lent = args.handle()?;
            let mut shell = engine
                .shells
                .remove(&lent)
                .ok_or_else(|| format!("no shell {lent}"))?;
            let inner = shell.0.take().ok_or_else(running)?;
            Answer::Admitted {
                shell: Box::new(inner),
                admitted: args
                    .maybe()?
                    .map(|item| one(item, Args::flag))
                    .transpose()?,
                watched: args.flag()?,
            }
        }
        "answer_called" => {
            let lent = args.handle()?;
            let source = args
                .maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?;
            let watched = args.flag()?;
            let outside = size(args.int()?)?;
            let failed = args.flag()?;
            let mut shell = engine
                .shells
                .remove(&lent)
                .ok_or_else(|| format!("no shell {lent}"))?;
            let inner = shell.0.take().ok_or_else(running)?;
            Answer::Called {
                shell: Box::new(inner),
                source: (!failed).then_some(source),
                watched,
                outside,
            }
        }
        "answer_streamed" => {
            let lent = args.handle()?;
            let stream = args
                .maybe()?
                .map(|item| {
                    let mut parts = spread(item)?;
                    Ok::<_, String>(FilterStream {
                        kind: parts.string()?,
                        config: parts.bytes()?,
                        requests: parts.flag()?,
                    })
                })
                .transpose()?;
            let watched = args.flag()?;
            let failed = args.flag()?;
            let mut shell = engine
                .shells
                .remove(&lent)
                .ok_or_else(|| format!("no shell {lent}"))?;
            let inner = shell.0.take().ok_or_else(running)?;
            Answer::Streamed {
                shell: Box::new(inner),
                stream: (!failed).then_some(stream),
                watched,
            }
        }
        "answer_resumed" => Answer::Resumed {
            now_us: args.int()?,
            waiting: args.flag()?,
            hidden: args
                .maybe()?
                .map(|item| {
                    let mut pair = spread(item)?;
                    Ok::<_, String>((strings(pair.list()?)?, strings(pair.list()?)?))
                })
                .transpose()?,
        },
        "answer_filtered" => Answer::Filtered(
            args.maybe()?
                .map(|item| {
                    let mut ran = spread(item)?;
                    Ok::<_, String>((status(ran.int()?)?, ran.bytes()?))
                })
                .transpose()?,
        ),
        "answer_read" => Answer::Read(
            args.maybe()?
                .map(|item| one(item, Args::bytes))
                .transpose()?,
        ),
        "answer_landed" => Answer::Landed,
        "answer_failed" => Answer::Failed(Fault::Host("the host failed")),
        other => return Err(format!("no task operation {other}")),
    };
    let step = engine
        .job(handle)?
        .job
        .answer(answer)
        .ok_or_else(|| "the task has ended".to_owned())?;
    Ok(engine.land(handle, step))
}

/// A request, or a batch of them run in order whose last reply is the
/// batch's: a frame goes with the operation that reads it, in one call.
fn call(request: &[u8]) -> Reply {
    let mut bytes = request;
    let Some(Item::List(items)) = Item::decode(&mut bytes) else {
        return Err("a request is malformed".to_owned());
    };
    if !matches!(items.first(), Some(Item::List(_))) {
        return run(items);
    }
    let mut reply = Ok(Item::Nil);
    for item in items {
        let Item::List(request) = item else {
            return Err("a batch holds a request that is no list".to_owned());
        };
        reply = Ok(run(request)?);
    }
    reply
}

fn run(request: Vec<Item>) -> Reply {
    let mut args = Args::new(request);
    let target = args.string()?;
    let op = args.string()?;
    ENGINE.with_borrow_mut(|engine| match target.as_str() {
        "shell" => shell_call(engine, &op, &mut args),
        "task" => task_call(engine, &op, &mut args),
        "namespace" => crate::namespace::call(&op, &mut args),
        "ram_index" => crate::ram_index::call(&op, &mut args),
        other => Err(format!("no engine target {other}")),
    })
}

/// Run one engine request, the args buffer's first `len` bytes: 0 when it
/// ran, its reply at `mirage_rs_engine_output`; 1 when it was refused, the
/// reason there instead.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_engine(len: usize) -> i32 {
    let args = ARGS.with_borrow_mut(std::mem::take);
    let reply = call(&args[..len.min(args.len())]);
    ARGS.with_borrow_mut(|kept| {
        if kept.capacity() < args.capacity() {
            *kept = args;
        }
    });
    ENGINE.with_borrow_mut(|engine| {
        engine.out.clear();
        mirage_rs::release_capacity(&mut engine.out);
        match reply {
            Ok(item) => {
                item.encode(&mut engine.out);
                0
            }
            Err(reason) => {
                engine.out.extend_from_slice(reason.as_bytes());
                1
            }
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_engine_output() -> *const u8 {
    ENGINE.with_borrow(|engine| engine.out.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_engine_output_len() -> usize {
    ENGINE.with_borrow(|engine| engine.out.len())
}

/// Release a large request and reply after the host has copied the result.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_engine_release() {
    ARGS.with_borrow_mut(clear_scratch);
    ENGINE.with_borrow_mut(|engine| clear_scratch(&mut engine.out));
}

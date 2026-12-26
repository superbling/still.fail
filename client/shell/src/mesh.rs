//! Native mesh scopes outlive the Node process that configures the front.
use futures::StreamExt;
use tokio::io::AsyncWriteExt;
use iroh::{Watcher, Endpoint, EndpointAddr, RelayConfig, RelayMap, RelayMode, RelayUrl, SecretKey};
#[cfg(test)]
use iroh::endpoint::presets::Minimal;
use mesh_transport::{
    announcement::bounded_address,
    hub::Hub,
    identity::{Binding, neighbor_secret},
    routing::Scope,
    runtime::{ALPN, Peer, Runtime},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::Mutex;

/// How long closing a scope's endpoint or runtime may wait on draining connections before moving on.
const SCOPE_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long binding a scope's underlay or bootstrap endpoint may take before failing the configuration call.
const SCOPE_BIND_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Scopes {
    pub hub: Arc<Hub>,
    scopes: Arc<Mutex<BTreeMap<Scope, Kept>>>,
    /// Sealed to `true` under `self.scopes` by `clear()`, rejecting both in-flight and queued
    /// `configure` / `configure_root` calls once the owning endpoint starts closing.
    closed: AtomicBool,
    /// Active in-flight `configure` / `configure_root` operations keyed by scope, released on drop
    /// by `InFlightGuard`. `remove(scope)` drops any entry for `scope` without inserting one for
    /// unknown scopes, keeping this map bounded by concurrent in-flight operations.
    in_flight: Arc<std::sync::Mutex<BTreeMap<Scope, u64>>>,
    next_op_id: AtomicU64,
    next_watch_id: AtomicU64,
    changed: tokio::sync::watch::Sender<u64>,
    subscriptions: std::sync::Mutex<BTreeMap<u64, Task>>,
    configure_lock:Mutex<()>,
    relay_token_lock: Mutex<()>,
    bootstrap_opening:Arc<tokio::sync::Semaphore>,
    bootstrap_changes:Arc<tokio::sync::Notify>,
    /// The relay token of the endpoint these scopes are of (bound with, or the latest `insertRelay` brought): each
    /// scope's endpoints carry it on their relays, handed on to a neighbor key (`set_relay_token`, `relay_mode`).
    relay_token: std::sync::Mutex<Option<String>>,
    #[cfg(test)]
    scopes_lock_wait: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    configure_lock_wait: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    test_bind_hook: std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>,
    #[cfg(test)]
    test_token_sync_hook: std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>,
}
struct Task(tokio::task::JoinHandle<()>);
impl Drop for Task { fn drop(&mut self) { self.0.abort(); } }
struct InFlightGuard {
    map: Arc<std::sync::Mutex<BTreeMap<Scope, u64>>>,
    scope: Scope,
    id: u64,
}
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let mut map = self.map.lock().unwrap();
        if map.get(&self.scope) == Some(&self.id) {
            map.remove(&self.scope);
        }
    }
}
impl Default for Scopes {
    fn default() -> Self {
        Self { hub: Arc::new(Hub::default()), scopes: Arc::new(Mutex::new(BTreeMap::new())),
            closed: AtomicBool::new(false),
            in_flight: Arc::new(std::sync::Mutex::new(BTreeMap::new())),
            next_op_id: AtomicU64::new(0),
            next_watch_id: AtomicU64::new(0),
            changed: tokio::sync::watch::channel(0).0, subscriptions: std::sync::Mutex::new(BTreeMap::new()),
            configure_lock:Mutex::new(()),
            relay_token_lock: Mutex::new(()),
            bootstrap_opening:Arc::new(tokio::sync::Semaphore::new(4)),
            bootstrap_changes:Arc::new(tokio::sync::Notify::new()),
            relay_token: std::sync::Mutex::new(None),
            #[cfg(test)]
            scopes_lock_wait: Arc::new(tokio::sync::Notify::new()),
            #[cfg(test)]
            configure_lock_wait: Arc::new(tokio::sync::Notify::new()),
            #[cfg(test)]
            test_bind_hook: std::sync::Mutex::new(None),
            #[cfg(test)]
            test_token_sync_hook: std::sync::Mutex::new(None) }
    }
}
struct Kept {
    _address_watch: Task,
    watch_id: u64,
    published_address: EndpointAddr,
    runtime: Runtime,
    endpoint: Endpoint,
    binding: Binding,
    policy: mesh_transport::policy::TransitPolicy,
    relays: Vec<RelayUrl>,
    bootstrap_endpoint:Option<Endpoint>,
    private_peers: Vec<Peer>,
    public_peers: BTreeMap<iroh::EndpointId, Peer>,
    bootstraps: BTreeMap<iroh::EndpointId, Bootstrap>,
    bootstrap_version: u64,
    leaf_connections: BTreeMap<[u8;32], ([u8;32], [u8;32], Task)>,
}
struct Bootstrap { generation:u64, address:EndpointAddr, version:u64, _task:Task }

/// Runs `work` in a detached task and waits up to `limit` for completion. Returning on deadline
/// leaves the spawned task running to completion instead of dropping `work` mid-flight.
async fn finish_detached_bounded<F>(work: F, limit: Duration) -> bool
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        work.await;
        let _ = tx.send(());
    });
    tokio::time::timeout(limit, rx).await.is_ok()
}

/// Closes `endpoint` in a detached task so a deadline stops waiting without dropping
/// `iroh::Endpoint::close()` mid-drain (which would leave its socket actor unclosed).
async fn close_endpoint_bounded(endpoint: Endpoint, limit: Duration) {
    let _ = finish_detached_bounded(async move { endpoint.close().await; }, limit).await;
}

async fn close_bound_lane(endpoint: Endpoint, runtime: Runtime) {
    let _ = tokio::join!(
        close_endpoint_bounded(endpoint, SCOPE_CLOSE_TIMEOUT),
        finish_detached_bounded(async move { runtime.close().await; }, SCOPE_CLOSE_TIMEOUT),
    );
}

async fn close_kept(mut kept: Kept) {
    kept.bootstraps.clear();
    kept.leaf_connections.clear();
    let bootstrap = kept.bootstrap_endpoint.take();
    let _ = tokio::join!(
        close_bound_lane(kept.endpoint, kept.runtime),
        async move {
            if let Some(endpoint) = bootstrap {
                close_endpoint_bounded(endpoint, SCOPE_CLOSE_TIMEOUT).await;
            }
        },
    );
}
#[derive(Deserialize)]
struct GivenPeer {
    binding: Binding,
    address: EndpointAddr,
}
/// How long pure local-IP address changes on a scope endpoint are coalesced before waking
/// announcement subscribers. Relay URL changes still notify immediately.
const SCOPE_IP_DEBOUNCE: Duration = Duration::from_secs(5);
/// Slow keep-alive and idle timeout for per-scope underlay/bootstrap endpoints (matching `keep.rs`):
/// active mesh neighbor routes run their own path probes, so idle underlay connections do not need
/// rapid QUIC keep-alives.
const SCOPE_CONN_KEEP_ALIVE: Duration = Duration::from_secs(15);
const SCOPE_PATH_KEEP_ALIVE: Duration = Duration::from_secs(15);
const SCOPE_PATH_IDLE: Duration = Duration::from_secs(60);
const SCOPE_BACKUP_KEEP_ALIVE: Duration = Duration::from_secs(15);
const SCOPE_BACKUP_PATH_IDLE: Duration = Duration::from_secs(45);

fn scope_transport() -> iroh::endpoint::QuicTransportConfig {
    iroh::endpoint::QuicTransportConfig::builder()
        .keep_alive_interval(SCOPE_CONN_KEEP_ALIVE)
        .default_path_keep_alive_interval(SCOPE_PATH_KEEP_ALIVE)
        .default_path_max_idle_timeout(SCOPE_PATH_IDLE)
        .build()
}

async fn commit_published_address(
    scopes: &WeakScopes,
    scope: Scope,
    watch_id: u64,
    next: EndpointAddr,
    changed: &tokio::sync::watch::Sender<u64>,
) -> bool {
    let Some(scopes) = scopes.upgrade() else {
        return false;
    };
    {
        let mut scopes = scopes.lock().await;
        let Some(kept) = scopes.get_mut(&scope) else {
            return false;
        };
        if kept.watch_id != watch_id {
            return false;
        }
        kept.published_address = next;
    }
    changed.send_modify(|version| *version = version.wrapping_add(1));
    true
}

async fn run_address_watch<S>(
    scopes: WeakScopes,
    scope: Scope,
    watch_id: u64,
    mut last_bounded: EndpointAddr,
    mut addresses: S,
    changed: tokio::sync::watch::Sender<u64>,
) where
    S: futures::Stream<Item = EndpointAddr> + Unpin,
{
    let mut pending_ip: Option<EndpointAddr> = None;
    let debounce = tokio::time::sleep(SCOPE_IP_DEBOUNCE);
    tokio::pin!(debounce);
    loop {
        tokio::select! {
            biased;
            maybe = addresses.next() => {
                let Some(raw) = maybe else { break };
                let next = bounded_address(raw);
                if next == last_bounded {
                    pending_ip = None;
                    continue;
                }
                if relay_urls_of(&next) != relay_urls_of(&last_bounded) {
                    last_bounded = next.clone();
                    pending_ip = None;
                    if !commit_published_address(&scopes, scope, watch_id, next, &changed).await {
                        break;
                    }
                } else {
                    if pending_ip.is_none() {
                        debounce.as_mut().reset(tokio::time::Instant::now() + SCOPE_IP_DEBOUNCE);
                    }
                    pending_ip = Some(next);
                }
            }
            () = &mut debounce, if pending_ip.is_some() => {
                if let Some(next) = pending_ip.take() {
                    if next != last_bounded {
                        last_bounded = next.clone();
                        if !commit_published_address(&scopes, scope, watch_id, next, &changed).await {
                            break;
                        }
                    }
                }
            }
        }
    }
}

fn relay_urls_of(addr: &EndpointAddr) -> BTreeSet<RelayUrl> {
    addr.addrs
        .iter()
        .filter_map(|a| match a {
            iroh::TransportAddr::Relay(url) => Some(url.clone()),
            _ => None,
        })
        .collect()
}

/// A scope's underlay or bootstrap endpoint, as the main endpoint is built (iroh_ops.rs `bind`): home on every relay
/// of its own, so net_report has no home to choose and runs neither its HTTPS `/ping` probes (three a relay) nor its
/// captive-portal check, and no portmapper. A scope's relays take no QAD (`scope_relay`), so those probes were the
/// only way such an endpoint found a home: each bind and network change dialled every relay three times over
/// (hundreds of short TCP connections, thousands in TIME_WAIT on Windows) and asked the gateway over UPnP.
fn scope_endpoint_builder() -> iroh::endpoint::Builder {
    mesh_transport::pq_endpoint_builder()
        .home_on_every_relay()
        .net_report_config(iroh::NetReportConfig::minimal())
        .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
        .transport_config(scope_transport())
        .backup_path_timing(SCOPE_BACKUP_KEEP_ALIVE, SCOPE_BACKUP_PATH_IDLE)
}
/// A scope endpoint's config of `relay`: the root endpoint's relay token on it, handed on to `own` where that is not the
/// root's key (a neighbor key, `neighbor_secret`), as still.fail's relays admit only the endpoint a token names.
pub(crate) fn scope_relay(relay: &RelayUrl, root: &SecretKey, own: &SecretKey, token: Option<&str>) -> RelayConfig {
    let config = RelayConfig::new(relay.clone(), None);
    match token {
        Some(token) if own.public() == root.public() => config.with_auth_token(token),
        Some(token) => config.with_auth_token(iroh_relay::delegate::delegate(root, token, own.public())),
        None => config,
    }
}
fn scope(value: &Value) -> Result<Scope, String> {
    hex::decode(
        value
            .get("scope")
            .and_then(Value::as_str)
            .ok_or("missing mesh scope")?,
    )
    .map_err(|e| e.to_string())?
    .try_into()
    .map_err(|_| "mesh scope must be 32 bytes".into())
}
// NAPI represents JS numbers beyond u32 as JSON floating-point numbers. Their
// integer value remains exact through MAX_SAFE; reject fractions and overflow.
fn safe_integer(value: &Value) -> Option<u64> {
    let n=value.as_f64()?;
    (n.is_finite() && n>=0.0 && n<=9_007_199_254_740_991.0 && n.fract()==0.0).then_some(n as u64)
}
// Minimal endpoints have no address lookup. Only explicit IP addresses and
// allowed underlay relays may be dialed; a custom transport would recurse.
fn restrict_peer(peer: &mut Peer, allowed: &[RelayUrl]) -> Result<(), String> {
    if peer.address.addrs.iter().any(|a| matches!(a, iroh::TransportAddr::Custom(_))) {
        return Err("mesh neighbor cannot use a custom transport".into());
    }
    peer.address.addrs.retain(|a| match a {
        iroh::TransportAddr::Relay(url) => allowed.contains(url),
        iroh::TransportAddr::Ip(_) => true,
        _ => false,
    });
    Ok(())
}
impl Scopes {
    /// Push one bounded snapshot per change over the front's existing control
    /// socket. No timer, repeated status request, or separate public listener.
    #[allow(dead_code)]
    pub fn subscribe<W: tokio::io::AsyncWrite + Unpin + Send + 'static>(&self, id: u64, write: Arc<Mutex<W>>) -> Result<(), String> {
        self.subscribe_updates(id, move |snapshot| {
            let write = write.clone();
            async move {
                let mut bytes = serde_json::to_vec(&json!({"event":"meshScopes", "scopes":snapshot})).unwrap();
                bytes.push(b'\n');
                write.lock().await.write_all(&bytes).await.map_err(|e| e.to_string())
            }
        })
    }
    /// Every consumer has at most one snapshot being delivered. Changes during
    /// delivery coalesce in the watch channel, preserving the newest state.
    /// Kept for `station/native/mesh`, which compiles this file directly.
    #[allow(dead_code)]
    pub fn subscribe_updates<F, U>(&self, id: u64, send: F) -> Result<(), String>
    where F: Fn(Vec<Value>) -> U + Send + 'static,
          U: std::future::Future<Output=Result<(),String>> + Send + 'static {
        self.subscribe_updates_until(id, std::future::pending(), send)
    }
    /// Same as `subscribe_updates`, cancelling the entire delivery loop (including `scopes.lock()`,
    /// `send`, and idle `changed` waits) as soon as `cancel` resolves.
    pub fn subscribe_updates_until<C, F, U>(&self, id: u64, cancel: C, send: F) -> Result<(), String>
    where C: std::future::Future<Output = ()> + Send + 'static,
          F: Fn(Vec<Value>) -> U + Send + 'static,
          U: std::future::Future<Output=Result<(),String>> + Send + 'static {
        let mut subscriptions = self.subscriptions.lock().unwrap();
        subscriptions.retain(|_, task| !task.0.is_finished());
        if subscriptions.len() >= 32 && !subscriptions.contains_key(&id) { return Err("too many mesh subscribers".into()); }
        let scopes = self.scopes.clone();
        let mut changed = self.changed.subscribe();
        #[cfg(test)]
        let scopes_lock_wait = self.scopes_lock_wait.clone();
        let task = tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = cancel => {}
                _ = async move {
                    loop {
                        changed.borrow_and_update();
                        #[cfg(test)]
                        scopes_lock_wait.notify_waiters();
                        let snapshot: Vec<Value> = scopes.lock().await.iter().map(|(scope, kept)|
                            json!({"scope":hex::encode(scope), "descriptor":{"binding":kept.binding,"address":kept.published_address}})).collect();
                        if send(snapshot).await.is_err() { break; }
                        if changed.changed().await.is_err() { break; }
                    }
                } => {}
            }
        });
        subscriptions.insert(id, Task(task));
        Ok(())
    }
    pub fn unsubscribe(&self, id: u64) { self.subscriptions.lock().unwrap().remove(&id); }
    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn notify_changed(&self) {
        self.changed.send_modify(|version| *version = version.wrapping_add(1));
    }
    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) async fn lock_scopes_for_test(&self) -> impl Drop + '_ {
        self.scopes.lock().await
    }
    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn scopes_lock_wait(&self) -> Arc<tokio::sync::Notify> {
        self.scopes_lock_wait.clone()
    }
    fn register_in_flight(&self, scope: Scope) -> InFlightGuard {
        let id = self.next_op_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.in_flight.lock().unwrap().insert(scope, id);
        InFlightGuard { map: self.in_flight.clone(), scope, id }
    }
    fn is_in_flight(&self, guard: &InFlightGuard) -> bool {
        self.in_flight.lock().unwrap().get(&guard.scope) == Some(&guard.id)
    }
    #[cfg(test)]
    async fn hit_hook(hook: &std::sync::Mutex<Option<(tokio::sync::oneshot::Sender<()>, tokio::sync::oneshot::Receiver<()>)>>) {
        let pair = hook.lock().unwrap().take();
        if let Some((entered, release)) = pair {
            let _ = entered.send(());
            let _ = release.await;
        }
    }
    /// The endpoint's relay token from now on (`root`: its key), on the relays of every scope's endpoints now and of
    /// those made after (a relay already connected presents it from its next dial).
    pub async fn set_relay_token(&self, root: &SecretKey, token: Option<String>) {
        {
            let mut held = self.relay_token.lock().unwrap();
            if *held == token { return; }
            *held = token.clone();
        }
        let _apply = self.relay_token_lock.lock().await;
        let (targets, token) = {
            let scopes = self.scopes.lock().await;
            // (the latest once in turn: a token given meanwhile, after this one, is the one put on)
            let token = self.relay_token.lock().unwrap().clone();
            let mut targets = Vec::new();
            for kept in scopes.values() {
                for endpoint in std::iter::once(&kept.endpoint).chain(kept.bootstrap_endpoint.as_ref()) {
                    targets.push((endpoint.clone(), kept.relays.clone()));
                }
            }
            (targets, token)
        };
        for (endpoint, relays) in targets {
            for relay in &relays {
                endpoint.insert_relay(relay.clone(), Arc::new(scope_relay(relay, root, endpoint.secret_key(), token.as_deref()))).await;
            }
        }
    }
    /// The relays of a scope's endpoint under `own`, with the root endpoint's relay token (`scope_relay`),
    /// returning the token applied so a bind completed outside `self.scopes` can catch up if a newer token arrived.
    fn relay_mode_with_token(&self, root: &SecretKey, own: &SecretKey, relays: &[RelayUrl]) -> (RelayMode, Option<String>) {
        let token = self.relay_token.lock().unwrap().clone();
        if relays.is_empty() { return (RelayMode::Disabled, token); }
        let mode = RelayMode::Custom(RelayMap::from_iter(relays.iter().map(|relay| scope_relay(relay, root, own, token.as_deref()))));
        (mode, token)
    }
    async fn apply_relay_token(&self, root: &SecretKey, endpoint: &Endpoint, relays: &[RelayUrl], token: Option<&str>) {
        #[cfg(test)]
        Self::hit_hook(&self.test_token_sync_hook).await;
        for relay in relays {
            endpoint.insert_relay(relay.clone(), Arc::new(scope_relay(relay, root, endpoint.secret_key(), token))).await;
        }
    }
    /// Called only with the station's admitted directory. A self-signed binding
    /// confirms identities; it does not grant workspace membership.
    pub async fn configure(&self, key: &SecretKey, value: &Value) -> Result<Value, String> {
        let scope = scope(value)?;
        let transit = value.get("transit").and_then(Value::as_bool).unwrap_or(false);
        let raw = value
            .get("peers")
            .and_then(Value::as_array)
            .ok_or("missing mesh peers")?;
        if raw.len() > mesh_transport::routing::MAX_NODES {
            return Err("too many mesh peers".into());
        }
        let relays: Vec<RelayUrl> = serde_json::from_value(value.get("relayUrls").cloned().unwrap_or(json!([]))).map_err(|e|e.to_string())?;
        let globals: Vec<mesh_transport::global_registration::Registration> = serde_json::from_value(value.get("globalRelays").cloned().unwrap_or(json!([]))).map_err(|e|e.to_string())?;
        for global in &globals {global.validate()?;}
        let policy=mesh_transport::policy::TransitPolicy::new(relays.clone(),globals.iter().map(|r|mesh_transport::policy::Global {node:r.node,generation:r.generation}).collect())?;
        let relays=policy.relay_urls.clone();
        let mut peers = Vec::with_capacity(raw.len());
        for peer in raw {
            let peer: GivenPeer =
                serde_json::from_value(peer.clone()).map_err(|e| e.to_string())?;
            if peer.address.addrs.len() > 8 {
                return Err("too many mesh peer addresses".into());
            }
            let given=Peer::from_binding(&peer.binding, peer.address, scope, 0).map_err(str::to_owned)?;
            // Old-lane announcements can coexist during a workspace policy
            // update; they remain authenticated records, never usable neighbors.
            if peer.binding.policy == policy.digest() {peers.push(given);}
        }
        let mut identities = BTreeSet::new();
        let mut nodes = BTreeSet::from([*key.public().as_bytes()]);
        for peer in &peers {
            if !identities.insert(peer.address.id) { return Err("duplicate mesh neighbor".into()); }
            nodes.insert(peer.node);
        }
        if nodes.len() + globals.len() > mesh_transport::routing::MAX_NODES { return Err("too many mesh nodes".into()); }
        if peers.iter().map(|p| p.node).collect::<BTreeSet<_>>().len() != peers.len() {
            return Err("duplicate mesh endpoint".into());
        }
        let (generation, old, guard) = {
            let mut scopes = self.scopes.lock().await;
            if self.closed.load(Ordering::SeqCst) {
                return Err("mesh scopes closed".into());
            }
            let generation = match scopes.get(&scope) {
                Some(kept) if kept.binding.transit != transit => kept.binding.generation.checked_add(1).ok_or("mesh generation exhausted")?,
                Some(kept) => kept.binding.generation,
                None => 1,
            };
            let old = if scopes.get(&scope).is_some_and(|kept| kept.policy != policy) {
                self.hub.remove(scope);
                scopes.remove(&scope)
            } else {
                None
            };
            if let Some(kept) = scopes.get_mut(&scope) {
                for peer in &mut peers { restrict_peer(peer, &relays)?; }
                // A changed allowlist replaces the entire lane above. This branch
                // only admits new addresses under its fixed existing policy.
                let binding = if kept.binding.transit != transit {
                    Binding::sign(key, scope, policy.digest(), generation, transit)
                } else { kept.binding.clone() };
                let private_peers = peers.clone();
                for public in kept.public_peers.values_mut() {
                    restrict_peer(public, &relays)?;
                    peers.push(public.clone());
                }
                kept.runtime.directory_proven(peers, binding.clone()).await?;
                kept.private_peers = private_peers;
                identities.extend(kept.public_peers.values().map(|p| p.address.id));
                kept.relays = relays;
                if kept.binding.transit != transit {
                    kept.binding = binding;
                    self.changed.send_modify(|version| *version = version.wrapping_add(1));
                }
                return Ok(json!({"binding":kept.binding,"address":kept.published_address}));
            }
            if scopes.len() >= 32 {
                return Err("too many mesh scopes".into());
            }
            let guard = self.register_in_flight(scope);
            (generation, old, guard)
        };
        if let Some(old) = old {
            close_kept(old).await;
        }
        for peer in &mut peers { restrict_peer(peer, &relays)?; }
        let binding = Binding::sign(key, scope, policy.digest(), generation, transit);
        let own = neighbor_secret(key, scope, policy.digest());
        let (relay_mode, mut token_used) = self.relay_mode_with_token(key, &own, &relays);
        #[cfg(test)]
        Self::hit_hook(&self.test_bind_hook).await;
        let endpoint = tokio::time::timeout(
            SCOPE_BIND_TIMEOUT,
            scope_endpoint_builder()
                .relay_mode(relay_mode)
                .secret_key(own)
                .alpns(vec![ALPN.to_vec()])
                .relay_allowlist(relays.clone())
                .bind(),
        )
        .await
        .map_err(|_| "mesh scope endpoint bind timed out".to_string())?
        .map_err(|e| e.to_string())?;
        let private_peers = peers.clone();
        let runtime = match Runtime::start_proven(endpoint.clone(), binding.clone(), peers, false) {
            Ok(runtime) => runtime,
            Err(error) => {
                close_endpoint_bounded(endpoint, SCOPE_CLOSE_TIMEOUT).await;
                return Err(error);
            }
        };
        let initial_address = bounded_address(endpoint.addr());
        let answer = json!({"binding":binding,"address":initial_address});
        loop {
            let current = self.relay_token.lock().unwrap().clone();
            if current != token_used {
                self.apply_relay_token(key, &endpoint, &relays, current.as_deref()).await;
                token_used = current;
                continue;
            }
            let mut scopes = self.scopes.lock().await;
            if self.closed.load(Ordering::SeqCst) || !self.is_in_flight(&guard) {
                drop(scopes);
                close_bound_lane(endpoint, runtime).await;
                return Err("mesh scope removed or cleared".into());
            }
            if self.relay_token.lock().unwrap().clone() != token_used {
                drop(scopes);
                continue;
            }
            if scopes.contains_key(&scope) || scopes.len() >= 32 {
                let reason = if scopes.contains_key(&scope) { "mesh scope already configured" } else { "too many mesh scopes" };
                drop(scopes);
                close_bound_lane(endpoint, runtime).await;
                return Err(reason.into());
            }
            // Publish to Hub and `scopes` synchronously with zero `.await` between them so
            // cancellation can never split the two tables.
            if let Err(error) = self.hub.insert(scope, runtime.transport.clone()) {
                drop(scopes);
                close_bound_lane(endpoint, runtime).await;
                return Err(error.to_string());
            }
            let watch_id = self.next_watch_id.fetch_add(1, Ordering::Relaxed) + 1;
            let weak = Arc::downgrade(&self.scopes);
            let addresses = endpoint.watch_addr().stream();
            let changed = self.changed.clone();
            let initial_watch_addr = initial_address.clone();
            let address_watch = Task(tokio::spawn(async move {
                run_address_watch(weak, scope, watch_id, initial_watch_addr, addresses, changed).await;
            }));
            scopes.insert(
                scope,
                Kept {
                    _address_watch: address_watch,
                    watch_id,
                    published_address: initial_address,
                    runtime,
                    endpoint,
                    binding,
                    policy,
                    relays,
                    bootstrap_endpoint: None,
                    private_peers,
                    public_peers: BTreeMap::new(),
                    bootstraps: BTreeMap::new(),
                    bootstrap_version: 0,
                    leaf_connections: BTreeMap::new(),
                },
            );
            self.changed.send_modify(|version| *version = version.wrapping_add(1));
            return Ok(answer);
        }
    }
    /// The root endpoint authenticates bootstrap subscriptions. Their tasks and
    /// forwarding directories belong to the native scope, across Node handovers.
    pub async fn configure_root(&self, root:&Endpoint, value:&Value)->Result<Value,String> {
        use mesh_transport::global_registration::Registration;
        if self.closed.load(Ordering::SeqCst) { return Err("mesh scopes closed".into()); }
        #[cfg(test)]
        self.configure_lock_wait.notify_waiters();
        let _configure=self.configure_lock.lock().await;
        if self.closed.load(Ordering::SeqCst) { return Err("mesh scopes closed".into()); }
        let scope=scope(value)?;
        let globals:Vec<Registration>=serde_json::from_value(value.get("globalRelays").cloned().unwrap_or(json!([]))).map_err(|e|e.to_string())?;
        if globals.len()>32 {return Err("too many global mesh relays".into());}
        let mut nodes=BTreeSet::new();
        for global in &globals {
            global.validate()?;
            if global.node==root.id() || !nodes.insert(global.node) {return Err("duplicate global mesh relay".into());}
            if value.get("peers").and_then(Value::as_array).is_some_and(|peers|peers.iter().any(|peer|
                serde_json::from_value::<GivenPeer>(peer.clone()).is_ok_and(|peer|peer.binding.endpoint==*global.node.as_bytes()))) {
                return Err("global relay conflicts with private mesh identity".into());
            }
        }
        let answer=self.configure(root.secret_key(),value).await?;
        let need_bootstrap = {
            let mut scopes = self.scopes.lock().await;
            if self.closed.load(Ordering::SeqCst) { return Err("mesh scopes closed".into()); }
            let kept = scopes.get_mut(&scope).ok_or("mesh scope removed")?;
            kept.runtime.trusted_transit(globals.iter().map(|g| (*g.node.as_bytes(), g.generation)).collect()).await?;
            let obsolete: Vec<_> = kept.bootstraps.iter().filter(|(id, b)| !globals.iter().any(|g| g.node == **id && g.generation == b.generation)).map(|(id, _)| *id).collect();
            for id in obsolete {
                kept.bootstraps.remove(&id); // Abort the subscription before removing its admitted neighbor.
                kept.public_peers.remove(&id);
            }
            kept.runtime.directory_proven(kept.private_peers.iter().cloned().chain(kept.public_peers.values().cloned()).collect(), kept.binding.clone()).await?;
            if !globals.is_empty() && kept.bootstrap_endpoint.is_none() {
                Some((kept.relays.clone(), self.register_in_flight(scope)))
            } else {
                None
            }
        };
        let mut scopes = if let Some((relays, guard)) = need_bootstrap {
            let (relay_mode, mut token_used) = self.relay_mode_with_token(root.secret_key(), root.secret_key(), &relays);
            let ep = tokio::time::timeout(
                SCOPE_BIND_TIMEOUT,
                scope_endpoint_builder()
                    .secret_key(root.secret_key().clone())
                    .relay_allowlist(relays.clone())
                    .relay_mode(relay_mode)
                    .bind(),
            )
            .await
            .map_err(|_| "mesh bootstrap endpoint bind timed out".to_string())?
            .map_err(|e| e.to_string())?;
            loop {
                let current = self.relay_token.lock().unwrap().clone();
                if current != token_used {
                    self.apply_relay_token(root.secret_key(), &ep, &relays, current.as_deref()).await;
                    token_used = current;
                    continue;
                }
                let mut scopes = self.scopes.lock().await;
                if self.closed.load(Ordering::SeqCst) || !self.is_in_flight(&guard) || !scopes.contains_key(&scope) {
                    drop(scopes);
                    close_endpoint_bounded(ep, SCOPE_CLOSE_TIMEOUT).await;
                    return Err("mesh scope removed".into());
                }
                if self.relay_token.lock().unwrap().clone() != token_used {
                    drop(scopes);
                    continue;
                }
                let kept = scopes.get_mut(&scope).unwrap();
                if kept.bootstrap_endpoint.is_none() {
                    kept.bootstrap_endpoint = Some(ep);
                    break scopes;
                }
                drop(scopes);
                close_endpoint_bounded(ep, SCOPE_CLOSE_TIMEOUT).await;
                break self.scopes.lock().await;
            }
        } else {
            self.scopes.lock().await
        };
        if self.closed.load(Ordering::SeqCst) { return Err("mesh scopes closed".into()); }
        let kept = scopes.get_mut(&scope).ok_or("mesh scope removed")?;
        let opening=self.bootstrap_opening.clone();
        for global in globals {
            if let Some(bootstrap)=kept.bootstraps.get_mut(&global.node) {
                bootstrap.address=global.address;
                continue;
            }
            kept.bootstrap_version=kept.bootstrap_version.checked_add(1).ok_or("mesh bootstrap version exhausted")?;
            let version=kept.bootstrap_version;
            let weak=Arc::downgrade(&self.scopes);
            let root=kept.bootstrap_endpoint.as_ref().unwrap().clone();let changed=self.changed.subscribe();let opening=opening.clone();
            let address=global.address.clone();let generation=global.generation;let node=global.node;
            let ready=self.bootstrap_changes.clone();
            let task=tokio::spawn(async move { bootstrap_loop(weak,scope,version,root,global,changed,opening,ready).await; });
            kept.bootstraps.insert(node,Bootstrap {generation,address,version,_task:Task(task)});
        }
        Ok(answer)
    }
    /// The native connection, not a Node serving process, owns the attachment.
    pub async fn attach_leaf(&self, root:&Endpoint, connection:iroh::endpoint::Connection, value:&Value) -> Result<Value,String> {
        use mesh_transport::leaf::Attachment;
        let scope=scope(value)?;
        let descriptor:GivenPeer=serde_json::from_value(value.get("descriptor").cloned().ok_or("missing leaf descriptor")?).map_err(|e|e.to_string())?;
        if descriptor.binding.endpoint!=*connection.remote_id().as_bytes() || descriptor.binding.transit || connection.close_reason().is_some() {return Err("leaf does not match its authenticated connection".into());}
        let target:iroh::EndpointId=serde_json::from_value(value.get("target").cloned().ok_or("missing leaf target")?).map_err(|e|e.to_string())?;
        let expires=value.get("expiresUnixMs").and_then(safe_integer).ok_or("invalid leaf credential expiry")?;
        let mut scopes=self.scopes.lock().await;
        let kept=scopes.get_mut(&scope).ok_or("mesh scope removed")?;
        let previous:Vec<_>=kept.leaf_connections.iter().filter(|(_, (leaf, destination, _))| *leaf==descriptor.binding.endpoint && *destination==*target.as_bytes()).map(|(id,_)|*id).collect();
        if previous.is_empty() && kept.leaf_connections.len()>=mesh_transport::leaf::MAX_ATTACHMENTS {return Err("leaf connection capacity".into());}
        let mut peer=Peer::from_binding(&descriptor.binding,descriptor.address,scope,1).map_err(str::to_owned)?;
        restrict_peer(&mut peer,&kept.relays)?;
        let id=*SecretKey::generate().public().as_bytes();
        let attachment=Attachment::sign(root.secret_key(),kept.binding.clone(),descriptor.binding,*target.as_bytes(),id,expires).map_err(str::to_owned)?;
        kept.runtime.attach_leaf(attachment.clone(),Some(peer)).await?;
        for old in previous { kept.leaf_connections.remove(&old); kept.runtime.detach_leaf(old).await; }
        let leaf=attachment.leaf.endpoint;
        let weak=Arc::downgrade(&self.scopes);
        let task=tokio::spawn(async move {
            connection.closed().await;
            if let Some(scopes)=weak.upgrade() {
                let mut scopes=scopes.lock().await;
                if let Some(kept)=scopes.get_mut(&scope) {kept.runtime.detach_leaf(id).await;kept.leaf_connections.remove(&id);}
            }
        });
        kept.leaf_connections.insert(id,(leaf,*target.as_bytes(),Task(task)));
        serde_json::to_value(attachment).map_err(|e|e.to_string())
    }
    pub async fn use_leaf(&self, root:&Endpoint, value:&Value) -> Result<(),String> {
        let scope=scope(value)?;
        let mut given=value.get("attachment").cloned().ok_or("missing leaf attachment")?;
        let expires=given.get("expires_unix_ms").and_then(safe_integer).ok_or("invalid leaf credential expiry")?;
        given["expires_unix_ms"]=Value::from(expires);
        let attachment:mesh_transport::leaf::Attachment=serde_json::from_value(given).map_err(|e|e.to_string())?;
        if attachment.leaf.endpoint!=*root.id().as_bytes() {return Err("attachment belongs to another leaf".into());}
        let scopes=self.scopes.lock().await;
        let kept=scopes.get(&scope).ok_or("mesh scope removed")?;
        kept.runtime.attach_leaf(attachment,None).await
    }
    pub async fn detach_leaf(&self,value:&Value)->Result<(),String> {
        let scope=scope(value)?;
        let id:[u8;32]=serde_json::from_value(value.get("attachmentId").cloned().ok_or("missing leaf attachment id")?).map_err(|e|e.to_string())?;
        let mut scopes=self.scopes.lock().await;
        if let Some(kept)=scopes.get_mut(&scope) {kept.leaf_connections.remove(&id);kept.runtime.detach_leaf(id).await;}
        Ok(())
    }
    pub async fn address(&self, text: &str, peer: iroh::EndpointId) -> Result<iroh::TransportAddr, String> {
        let scope = scope(&json!({"scope":text}))?;
        let scopes = self.scopes.lock().await;
        let kept = scopes.get(&scope).ok_or("mesh scope is not configured")?;
        Ok(iroh::TransportAddr::Custom(kept.runtime.transport.address(*peer.as_bytes())))
    }
    pub async fn remove(&self, value: &Value) -> Result<(), String> {
        let scope = scope(value)?;
        let removed = {
            let mut scopes = self.scopes.lock().await;
            self.in_flight.lock().unwrap().remove(&scope);
            self.hub.remove(scope);
            let removed = scopes.remove(&scope);
            if removed.is_some() {
                self.changed.send_modify(|version| *version = version.wrapping_add(1));
            }
            removed
        };
        if let Some(kept) = removed {
            close_kept(kept).await;
        }
        Ok(())
    }
    pub async fn clear(&self) {
        self.subscriptions.lock().unwrap().clear();
        let drained = {
            let mut scopes = self.scopes.lock().await;
            self.closed.store(true, Ordering::SeqCst);
            self.in_flight.lock().unwrap().clear();
            let drained = std::mem::take(&mut *scopes);
            for &scope in drained.keys() {
                self.hub.remove(scope);
            }
            drained
        };
        let mut closing = tokio::task::JoinSet::new();
        for (_, kept) in drained {
            closing.spawn(close_kept(kept));
        }
        while closing.join_next().await.is_some() {}
    }
}

type WeakScopes=std::sync::Weak<Mutex<BTreeMap<Scope,Kept>>>;
async fn bootstrap_own(scopes:&WeakScopes,scope:Scope,node:iroh::EndpointId,version:u64)->Result<mesh_transport::announcement::Descriptor,String> {
    let scopes=scopes.upgrade().ok_or("mesh scopes closed")?;
    let scopes=scopes.lock().await;
    let kept=scopes.get(&scope).ok_or("mesh scope removed")?;
    if kept.bootstraps.get(&node).map(|b|b.version)!=Some(version) {return Err("mesh bootstrap replaced".into());}
    Ok(mesh_transport::announcement::Descriptor {binding:kept.binding.clone(),address:kept.published_address.clone()})
}
async fn bootstrap_peer(scopes:&WeakScopes,scope:Scope,node:iroh::EndpointId,version:u64,descriptor:mesh_transport::announcement::Descriptor)->Result<(),String> {
    let scopes=scopes.upgrade().ok_or("mesh scopes closed")?;
    let mut scopes=scopes.lock().await;
    let kept=scopes.get_mut(&scope).ok_or("mesh scope removed")?;
    let bootstrap=kept.bootstraps.get(&node).filter(|b|b.version==version).ok_or("mesh bootstrap replaced")?;
    if descriptor.binding.policy!=kept.binding.policy || descriptor.binding.endpoint!=*node.as_bytes() || descriptor.binding.generation!=bootstrap.generation {return Err("mesh public identity changed".into());}
    let mut peer=Peer::from_binding(&descriptor.binding,descriptor.address,scope,bootstrap.generation).map_err(str::to_owned)?;
    restrict_peer(&mut peer,&kept.relays)?;
    let mut next=kept.public_peers.clone();next.insert(node,peer);
    kept.runtime.directory_proven(kept.private_peers.iter().cloned().chain(next.values().cloned()).collect(),kept.binding.clone()).await?;
    kept.public_peers=next;
    Ok(())
}
async fn bootstrap_loop(scopes:WeakScopes,scope:Scope,version:u64,root:Endpoint,global:mesh_transport::global_registration::Registration,mut changed:tokio::sync::watch::Receiver<u64>,opening:Arc<tokio::sync::Semaphore>,ready:Arc<tokio::sync::Notify>) {
    use mesh_transport::public_service::Subscription;
    let mut backoff=1;
    loop {
        let result=async {
            changed.borrow_and_update();
            let own=bootstrap_own(&scopes,scope,global.node,version).await?;
            let (policy,address)={let scopes=scopes.upgrade().ok_or("mesh scopes closed")?;let scopes=scopes.lock().await;
                let kept=scopes.get(&scope).ok_or("mesh scope removed")?;
                let bootstrap=kept.bootstraps.get(&global.node).filter(|b|b.version==version).ok_or("mesh bootstrap replaced")?;
                (kept.policy.clone(),bootstrap.address.clone())};
            let permit=opening.acquire().await.map_err(|_|"mesh bootstrap queue closed")?;
            let subscription=Subscription::open(&root,address,&own,&policy,global.generation).await?;
            drop(permit);
            bootstrap_peer(&scopes,scope,global.node,version,subscription.initial().clone()).await?;
            ready.notify_waiters();
            backoff=1;
            let (own_tx,own_rx)=tokio::sync::watch::channel(own);
            let (updates,mut incoming)=tokio::sync::mpsc::channel(1);
            let run=subscription.run(own_rx,updates);
            let publish=async {
                let mut previous=serde_json::to_vec(&*own_tx.borrow()).map_err(|e|e.to_string())?;
                loop {
                    changed.changed().await.map_err(|_|"mesh scope updates ended")?;
                    let own=bootstrap_own(&scopes,scope,global.node,version).await?;
                    let bytes=serde_json::to_vec(&own).map_err(|e|e.to_string())?;
                    if bytes==previous {continue;} previous=bytes;
                    own_tx.send(own).map_err(|_|"mesh bootstrap publisher ended")?;
                }
                #[allow(unreachable_code)] Ok::<(),String>(())
            };
            let consume=async {
                while let Some(descriptor)=incoming.recv().await {bootstrap_peer(&scopes,scope,global.node,version,descriptor).await?;}
                Err::<(),String>("mesh bootstrap updates ended".into())
            };
            tokio::select! {r=run=>r,r=publish=>r,r=consume=>r}
        }.await;
        if let Err(error)=result {eprintln!("mesh public bootstrap unavailable: {error}");}
        if bootstrap_own(&scopes,scope,global.node,version).await.is_err() {return;}
        // Retry a failed control subscription; keep its last admitted data path.
        tokio::time::sleep(std::time::Duration::from_secs(backoff)).await;
        backoff=(backoff*2).min(60);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scope_relay_disables_qad_and_delegates_auth_token() {
        let relay: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let root = SecretKey::from([61; 32]);
        let own = SecretKey::from([62; 32]);

        let bare = scope_relay(&relay, &root, &own, None);
        assert!(bare.quic.is_none());
        assert_eq!(bare.auth_token, None);

        let same = scope_relay(&relay, &root, &root, Some("h.p.s"));
        assert!(same.quic.is_none());
        assert_eq!(same.auth_token.as_deref(), Some("h.p.s"));

        let delegated = scope_relay(&relay, &root, &own, Some("h.p.s"));
        assert!(delegated.quic.is_none());
        let handed = delegated.auth_token.unwrap();
        let (token, signature) = iroh_relay::delegate::split(&handed).unwrap();
        assert_eq!(token, "h.p.s");
        assert!(root.public().verify(&iroh_relay::delegate::message(own.public(), token), &signature).is_ok());
    }

    #[test]
    fn javascript_credential_expiry_preserves_safe_integer_milliseconds() {
        let value=Value::from(1_794_930_000_000.0);
        assert_eq!(safe_integer(&value),Some(1_794_930_000_000));
        for value in [Value::from(1.5),Value::from(-1),Value::from(9_007_199_254_740_992u64),Value::Null] {
            assert_eq!(safe_integer(&value),None);
        }
    }
    #[tokio::test]
    #[ignore="real sockets: side test"]
    async fn native_global_bootstrap_forwards_and_removes_registered_neighbors() {
        use mesh_transport::public_service::{Scopes as PublicScopes,BOOTSTRAP_ALPN};
        tokio::time::timeout(std::time::Duration::from_secs(30),async {
            let scope=[93;32];let text=hex::encode(scope);let alpn=b"native-public-side/1";
            let key=SecretKey::from([94;32]);
            let public=Endpoint::builder(Minimal).secret_key(key.clone()).relay_mode(RelayMode::Disabled).alpns(vec![BOOTSTRAP_ALPN.to_vec()]).bind().await.unwrap();
            let service=PublicScopes::new(key,vec![],1).unwrap();
            let accept=public.clone();let service_task=service.clone();
            let serving=tokio::spawn(async move {
                let mut workers=tokio::task::JoinSet::new();
                for _ in 0..2 {
                    let conn=accept.accept().await.unwrap().await.unwrap();let service=service_task.clone();
                    workers.spawn(async move {let _=service.serve(conn).await;});
                }
                while workers.join_next().await.is_some() {}
            });
            let a=Scopes::default();let b=Scopes::default();
            let ea=Endpoint::builder(Minimal).secret_key(SecretKey::from([95;32])).relay_mode(RelayMode::Disabled).alpns(vec![alpn.to_vec()]).add_custom_transport(a.hub.clone()).bind().await.unwrap();
            let eb=Endpoint::builder(Minimal).secret_key(SecretKey::from([96;32])).relay_mode(RelayMode::Disabled).alpns(vec![alpn.to_vec()]).add_custom_transport(b.hub.clone()).bind().await.unwrap();
            let global=json!({"node":public.id(),"name":"side","generation":1,"revision":1,"address":public.addr()});
            let mut pa=a.configure_root(&ea,&json!({"scope":text,"peers":[],"globalRelays":[global]})).await.unwrap();
            let mut pb=b.configure_root(&eb,&json!({"scope":text,"peers":[],"globalRelays":[global]})).await.unwrap();
            // Each private directory knows its destination identity, with no direct underlay route.
            pa["address"]["addrs"]=json!([]);pb["address"]["addrs"]=json!([]);
            a.configure_root(&ea,&json!({"scope":text,"peers":[pb],"globalRelays":[global]})).await.unwrap();
            b.configure_root(&eb,&json!({"scope":text,"peers":[pa],"globalRelays":[global]})).await.unwrap();
            for scopes in [&a,&b] {
                loop {
                    let ready=scopes.bootstrap_changes.notified();tokio::pin!(ready);ready.as_mut().enable();
                    if scopes.scopes.lock().await[&scope].public_peers.contains_key(&public.id()) {break;}
                    ready.await;
                }
            }
            let server=eb.clone();let source=ea.id();
            let echo=tokio::spawn(async move {
                let conn=server.accept().await.unwrap().await.unwrap();assert_eq!(conn.remote_id(),source);
                let (mut send,mut recv)=conn.accept_bi().await.unwrap();let bytes=recv.read_to_end(65536).await.unwrap();
                send.write_all(&bytes).await.unwrap();send.finish().unwrap();conn.closed().await;
            });
            let target=eb.id();
            let addr=EndpointAddr::new(target).with_addrs([a.address(&text,target).await.unwrap()]);
            let conn=ea.connect(addr,alpn).await.unwrap();assert_eq!(conn.remote_id(),target);
            let (mut send,mut recv)=conn.open_bi().await.unwrap();let bytes=vec![93;65536];
            send.write_all(&bytes).await.unwrap();send.finish().unwrap();assert_eq!(recv.read_to_end(65536).await.unwrap(),bytes);
            assert_eq!(a.scopes.lock().await[&scope].runtime.routes(*target.as_bytes()).await[0].path,vec![*source.as_bytes(),*public.id().as_bytes(),*target.as_bytes()]);
            conn.close(0u32.into(),b"done");echo.await.unwrap();
            a.configure_root(&ea,&json!({"scope":text,"peers":[pb],"globalRelays":[]})).await.unwrap();
            let kept=a.scopes.lock().await;
            assert!(kept[&scope].public_peers.is_empty());assert!(kept[&scope].bootstraps.is_empty());
            assert!(kept[&scope].runtime.routes(*target.as_bytes()).await.is_empty());drop(kept);
            a.clear().await;b.clear().await;serving.await.unwrap();service.close().await;
            ea.close().await;eb.close().await;public.close().await;
        }).await.expect("native global bootstrap deadline");
    }
    #[test]
    fn neighbor_addresses_obey_the_scope_underlay_policy() {
        let allowed: RelayUrl = "https://allowed.example".parse().unwrap();
        let blocked: RelayUrl = "https://blocked.example".parse().unwrap();
        let key = SecretKey::from([30; 32]);
        let mut peer = Peer { binding: None, node: *key.public().as_bytes(), transit: true,
            address: EndpointAddr::new(key.public()).with_addrs([
                iroh::TransportAddr::Relay(allowed.clone()),
                iroh::TransportAddr::Relay(blocked.clone()),
                iroh::TransportAddr::Ip("127.0.0.1:1234".parse().unwrap()),
            ]) };
        restrict_peer(&mut peer, &[allowed.clone()]).unwrap();
        assert_eq!(peer.address.addrs.len(), 2);
        restrict_peer(&mut peer, &[]).unwrap();
        assert_eq!(peer.address.addrs.len(), 1);
        peer.address.addrs.insert(iroh::TransportAddr::Custom(mesh_transport::transport::address([1;32], mesh_transport::policy::TransitPolicy::empty().digest(), peer.node)));
        assert!(restrict_peer(&mut peer, &[]).is_err());
    }

    /// A scope's endpoint (a neighbor key of its own) carries the root endpoint's relay token handed on to it, the
    /// one it was made with and each one given after; none before any.
    #[tokio::test]
    async fn a_scope_endpoint_carries_the_roots_relay_token_handed_on() {
        let scopes = Scopes::default();
        let root = SecretKey::from([33; 32]);
        let relay: RelayUrl = "https://relay.example.test/".parse().unwrap();
        let scope = [10; 32];
        let handed = |scopes: &Scopes| {
            let scopes = scopes.scopes.try_lock().unwrap();
            let kept = scopes.get(&scope).unwrap();
            (kept.endpoint.id(), kept.endpoint.clone())
        };
        let token_on = |endpoint: Endpoint| {
            let relay = relay.clone();
            async move {
                let config = endpoint.remove_relay(&relay).await.unwrap();
                endpoint.insert_relay(relay, config.clone()).await;
                config.auth_token.clone()
            }
        };
        let config = json!({"scope": hex::encode(scope), "peers": [], "relayUrls": [relay.to_string()]});
        scopes.configure(&root, &config).await.unwrap();
        let (own, endpoint) = handed(&scopes);
        assert_ne!(own, root.public());
        assert_eq!(token_on(endpoint.clone()).await, None);
        for token in ["h.p.s", "h.p.t"] {
            scopes.set_relay_token(&root, Some(token.into())).await;
            let carried = token_on(endpoint.clone()).await.unwrap();
            let (said, signature) = iroh_relay::delegate::split(&carried).unwrap();
            assert_eq!(said, token);
            assert!(root.public().verify(&iroh_relay::delegate::message(own, said), &signature).is_ok());
        }
        // One made after a token was given carries it from the start.
        let later = Scopes::default();
        later.set_relay_token(&root, Some("h.p.s".into())).await;
        later.configure(&root, &config).await.unwrap();
        let (own, endpoint) = handed(&later);
        let carried = token_on(endpoint).await.unwrap();
        let (said, signature) = iroh_relay::delegate::split(&carried).unwrap();
        assert!(root.public().verify(&iroh_relay::delegate::message(own, said), &signature).is_ok());
        scopes.clear().await;
        later.clear().await;
    }

    #[tokio::test]
    async fn remove_during_in_flight_configure_revokes_scope_from_table_and_hub() {
        let scopes = Arc::new(Scopes::default());
        let root = SecretKey::from([44; 32]);
        let scope = [21; 32];
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *scopes.test_bind_hook.lock().unwrap() = Some((entered_tx, release_rx));
        let cfg = json!({"scope": hex::encode(scope), "peers": []});
        let scopes_bg = scopes.clone();
        let root_bg = root.clone();
        let task = tokio::spawn(async move { scopes_bg.configure(&root_bg, &cfg).await });
        entered_rx.await.unwrap();
        // `remove` runs while initial `configure` is binding outside `self.scopes`.
        scopes.remove(&json!({"scope": hex::encode(scope)})).await.unwrap();
        let _ = release_tx.send(());
        assert!(task.await.unwrap().is_err(), "revoked in-flight configure must fail");
        assert!(scopes.scopes.lock().await.is_empty());
        assert!(!scopes.hub.contains_scope(scope));
    }

    #[tokio::test]
    async fn remove_during_policy_replacement_revokes_scope_from_table_and_hub() {
        let scopes = Arc::new(Scopes::default());
        let root = SecretKey::from([45; 32]);
        let scope = [22; 32];
        // Install initial scope with no relays, then replace with a different policy (transit=false vs relayUrls).
        scopes.configure(&root, &json!({"scope": hex::encode(scope), "peers": []})).await.unwrap();
        assert!(scopes.hub.contains_scope(scope));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *scopes.test_bind_hook.lock().unwrap() = Some((entered_tx, release_rx));
        let replace_cfg = json!({"scope": hex::encode(scope), "peers": [], "relayUrls": ["https://relay.invalid/"]});
        let scopes_bg = scopes.clone();
        let root_bg = root.clone();
        let task = tokio::spawn(async move { scopes_bg.configure(&root_bg, &replace_cfg).await });
        entered_rx.await.unwrap();
        // Old scope was already removed from Hub and table; `remove` revokes the replacement too.
        assert!(!scopes.hub.contains_scope(scope));
        scopes.remove(&json!({"scope": hex::encode(scope)})).await.unwrap();
        let _ = release_tx.send(());
        assert!(task.await.unwrap().is_err(), "revoked policy replacement must fail");
        assert!(scopes.scopes.lock().await.is_empty());
        assert!(!scopes.hub.contains_scope(scope));
    }

    #[tokio::test]
    async fn cancel_during_token_catchup_never_leaves_orphan_hub_child() {
        let scopes = Arc::new(Scopes::default());
        let root = SecretKey::from([46; 32]);
        let scope = [23; 32];
        let (bind_entered_tx, bind_entered_rx) = tokio::sync::oneshot::channel();
        let (bind_release_tx, bind_release_rx) = tokio::sync::oneshot::channel();
        let (tok_entered_tx, tok_entered_rx) = tokio::sync::oneshot::channel();
        let (_tok_release_tx, tok_release_rx) = tokio::sync::oneshot::channel();
        *scopes.test_bind_hook.lock().unwrap() = Some((bind_entered_tx, bind_release_rx));
        *scopes.test_token_sync_hook.lock().unwrap() = Some((tok_entered_tx, tok_release_rx));
        let cfg = json!({"scope": hex::encode(scope), "peers": []});
        let scopes_bg = scopes.clone();
        let root_bg = root.clone();
        let task = tokio::spawn(async move { scopes_bg.configure(&root_bg, &cfg).await });
        bind_entered_rx.await.unwrap();
        // Change relay token while configure is outside `self.scopes` so it enters token catch-up.
        scopes.set_relay_token(&root, Some("h.p.s".into())).await;
        let _ = bind_release_tx.send(());
        // Wait until configure reaches token catch-up, then abort it (modeling `guarded_with` cancel) and `clear()`.
        tok_entered_rx.await.unwrap();
        task.abort();
        let _ = task.await;
        scopes.clear().await;
        assert!(scopes.scopes.lock().await.is_empty());
        assert!(!scopes.hub.contains_scope(scope));
    }

    #[tokio::test]
    async fn queued_configure_root_fails_after_clear_and_publishes_nothing() {
        let scopes = Arc::new(Scopes::default());
        let root_ep = Endpoint::builder(Minimal)
            .secret_key(SecretKey::from([48; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let scope_a = [24; 32];
        let scope_b = [25; 32];
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        *scopes.test_bind_hook.lock().unwrap() = Some((entered_tx, release_rx));
        let cfg_a = json!({"scope": hex::encode(scope_a), "peers": []});
        let cfg_b = json!({"scope": hex::encode(scope_b), "peers": []});
        let scopes_a = scopes.clone();
        let ep_a = root_ep.clone();
        let task_a = tokio::spawn(async move { scopes_a.configure_root(&ep_a, &cfg_a).await });
        entered_rx.await.unwrap();
        // Queue B behind A on `configure_lock` before `clear()` runs.
        let waiting_b = scopes.configure_lock_wait.notified();
        tokio::pin!(waiting_b);
        waiting_b.as_mut().enable();
        let scopes_b = scopes.clone();
        let ep_b = root_ep.clone();
        let task_b = tokio::spawn(async move { scopes_b.configure_root(&ep_b, &cfg_b).await });
        waiting_b.await;
        // Let B reach `self.configure_lock.lock().await` before closing.
        tokio::task::yield_now().await;
        scopes.clear().await;
        let _ = release_tx.send(());
        assert!(task_a.await.unwrap().is_err(), "in-flight configure_root A must fail after clear");
        assert!(task_b.await.unwrap().is_err(), "queued configure_root B must fail after clear");
        assert!(scopes.scopes.lock().await.is_empty());
        assert!(!scopes.hub.contains_scope(scope_a));
        assert!(!scopes.hub.contains_scope(scope_b));
        assert!(scopes.in_flight.lock().unwrap().is_empty());
        root_ep.close().await;
    }

    #[tokio::test]
    async fn removing_unknown_scopes_never_grows_in_flight_tracking() {
        let scopes = Scopes::default();
        for i in 0..64u8 {
            let scope = [i; 32];
            scopes.remove(&json!({"scope": hex::encode(scope)})).await.unwrap();
        }
        assert!(scopes.in_flight.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn detached_close_returns_on_deadline_while_background_work_finishes() {
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let (finished_tx, mut finished_rx) = tokio::sync::oneshot::channel();
        let completed = finish_detached_bounded(
            async move {
                let _ = started_tx.send(());
                let _ = release_rx.await;
                let _ = finished_tx.send(());
            },
            Duration::from_millis(20),
        )
        .await;
        assert!(!completed, "caller must return on deadline before slow close finishes");
        started_rx.await.unwrap();
        assert!(finished_rx.try_recv().is_err(), "close work must still be blocked on barrier");
        let _ = release_tx.send(());
        tokio::time::timeout(Duration::from_secs(2), finished_rx)
            .await
            .expect("detached close task must finish after barrier release")
            .unwrap();
    }

    #[tokio::test]
    async fn close_endpoint_bounded_detaches_close_so_endpoint_still_finishes_closing() {
        let ep = Endpoint::builder(Minimal)
            .secret_key(SecretKey::from([47; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        // Force immediate caller deadline expiration (0 ns): caller returns without dropping the close task.
        close_endpoint_bounded(ep.clone(), Duration::ZERO).await;
        // The detached task still drives `ep.close()` to completion.
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ep.is_closed() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("detached close task must finish closing endpoint");
    }

    #[test]
    fn relay_urls_of_extracts_only_relay_entries_and_ignores_ip_flaps() {
        let id = SecretKey::from([61; 32]).public();
        let r1: RelayUrl = "https://relay-1.example/".parse().unwrap();
        let r2: RelayUrl = "https://relay-2.example/".parse().unwrap();
        let a = EndpointAddr::new(id)
            .with_relay_url(r1.clone())
            .with_ip_addr("192.168.1.10:5000".parse().unwrap());
        let b = EndpointAddr::new(id)
            .with_relay_url(r1.clone())
            .with_ip_addr("192.168.1.10:5000".parse().unwrap())
            .with_ip_addr("192.168.156.0:5000".parse().unwrap());
        let c = EndpointAddr::new(id)
            .with_relay_url(r1.clone())
            .with_relay_url(r2.clone())
            .with_ip_addr("192.168.1.10:5000".parse().unwrap());
        assert_eq!(relay_urls_of(&a), relay_urls_of(&b), "IP-only flap keeps identical relay set");
        assert_ne!(relay_urls_of(&a), relay_urls_of(&c), "relay change differs");
    }

    struct AddrStream(tokio::sync::mpsc::UnboundedReceiver<EndpointAddr>);
    impl futures::Stream for AddrStream {
        type Item = EndpointAddr;
        fn poll_next(
            mut self: std::pin::Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Option<Self::Item>> {
            self.0.poll_recv(cx)
        }
    }

    #[tokio::test(start_paused = true)]
    async fn debounced_ip_rollback_never_leaks_uncommitted_address_to_snapshots_or_bootstrap() {
        let scopes = Scopes::default();
        let root = SecretKey::from([71; 32]);
        let scope_a = [72; 32];
        let scope_b = [73; 32];
        let r1: RelayUrl = "https://relay-1.example/".parse().unwrap();
        let r2: RelayUrl = "https://relay-2.example/".parse().unwrap();
        let cfg_a = json!({"scope": hex::encode(scope_a), "peers": [], "relayUrls": [r1.to_string()]});
        let cfg_b = json!({"scope": hex::encode(scope_b), "peers": []});
        scopes.configure(&root, &cfg_a).await.unwrap();
        scopes.configure(&root, &cfg_b).await.unwrap();

        let (addr_tx, addr_rx) = tokio::sync::mpsc::unbounded_channel();
        let (ep_id, watch_id, addr_a, addr_b, addr_c) = {
            let mut guard = scopes.scopes.lock().await;
            let kept = guard.get_mut(&scope_a).unwrap();
            let ep_id = kept.endpoint.id();
            let addr_a = EndpointAddr::new(ep_id)
                .with_relay_url(r1.clone())
                .with_ip_addr("192.168.1.10:5000".parse().unwrap());
            let addr_b = EndpointAddr::new(ep_id)
                .with_relay_url(r1.clone())
                .with_ip_addr("192.168.1.11:5000".parse().unwrap());
            let addr_c = EndpointAddr::new(ep_id)
                .with_relay_url(r1.clone())
                .with_relay_url(r2.clone())
                .with_ip_addr("192.168.1.11:5000".parse().unwrap());
            kept.published_address = addr_a.clone();
            let watch_id = scopes.next_watch_id.fetch_add(1, Ordering::Relaxed) + 1;
            kept.watch_id = watch_id;
            let weak = Arc::downgrade(&scopes.scopes);
            let changed = scopes.changed.clone();
            let initial = addr_a.clone();
            kept._address_watch = Task(tokio::spawn(async move {
                run_address_watch(weak, scope_a, watch_id, initial, AddrStream(addr_rx), changed).await;
            }));
            (ep_id, watch_id, addr_a, addr_b, addr_c)
        };
        let _ = (ep_id, watch_id);

        let (snap_tx, mut snap_rx) = tokio::sync::mpsc::unbounded_channel();
        scopes
            .subscribe_updates(91, move |snapshot| {
                let _ = snap_tx.send(snapshot);
                async { Ok(()) }
            })
            .unwrap();
        let addr_of = |snapshot: &[Value], target: Scope| -> EndpointAddr {
            let key = hex::encode(target);
            let entry = snapshot.iter().find(|v| v["scope"] == key).unwrap();
            serde_json::from_value(entry["descriptor"]["address"].clone()).unwrap()
        };

        let first = tokio::time::timeout(Duration::from_secs(1), snap_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr_of(&first, scope_a), addr_a);

        // A -> B (IP-only flap enters 5s debounce window).
        addr_tx.send(addr_b.clone()).unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;

        // Cross-scope change, new subscriber, reuse configure, and bootstrap_own all see committed A.
        scopes.notify_changed();
        let cross = tokio::time::timeout(Duration::from_secs(1), snap_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr_of(&cross, scope_a), addr_a, "cross-scope snapshot must keep committed A");
        let (late_tx, mut late_rx) = tokio::sync::mpsc::unbounded_channel();
        scopes
            .subscribe_updates(92, move |snapshot| {
                let _ = late_tx.send(snapshot);
                async { Ok(()) }
            })
            .unwrap();
        let late = tokio::time::timeout(Duration::from_secs(1), late_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr_of(&late, scope_a), addr_a, "new subscriber must see committed A");
        let reused = scopes.configure(&root, &cfg_a).await.unwrap();
        let reused_addr: EndpointAddr = serde_json::from_value(reused["address"].clone()).unwrap();
        assert_eq!(reused_addr, addr_a, "reused configure must return committed A");
        {
            let mut guard = scopes.scopes.lock().await;
            let kept = guard.get_mut(&scope_a).unwrap();
            let node = SecretKey::from([74; 32]).public();
            kept.bootstraps.insert(
                node,
                Bootstrap {
                    generation: 1,
                    address: addr_a.clone(),
                    version: 1,
                    _task: Task(tokio::spawn(std::future::pending())),
                },
            );
            drop(guard);
            let own = bootstrap_own(&Arc::downgrade(&scopes.scopes), scope_a, node, 1)
                .await
                .unwrap();
            assert_eq!(own.address, addr_a, "bootstrap_own must return committed A");
        }

        // B -> A within the 5s window cancels pending commit; no snapshot fires after 10s.
        addr_tx.send(addr_a.clone()).unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(10)).await;
        tokio::task::yield_now().await;
        assert!(snap_rx.try_recv().is_err(), "rollback inside debounce window emits no update");

        // Stable IP-only change B commits after 5s and updates snapshot before notify.
        addr_tx.send(addr_b.clone()).unwrap();
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(4)).await;
        tokio::task::yield_now().await;
        assert!(snap_rx.try_recv().is_err(), "B is still held before 5s");
        tokio::time::advance(Duration::from_secs(1)).await;
        let committed_b = tokio::time::timeout(Duration::from_secs(1), snap_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr_of(&committed_b, scope_a), addr_b, "B commits after 5s debounce");

        // Relay URL change commits C immediately before waking subscribers.
        addr_tx.send(addr_c.clone()).unwrap();
        let committed_c = tokio::time::timeout(Duration::from_secs(1), snap_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(addr_of(&committed_c, scope_a), addr_c, "relay change commits immediately");

        scopes.clear().await;
    }

    #[tokio::test]
    async fn scope_endpoint_builder_binds_with_slow_keepalive_and_backup_timing() {
        let ep = scope_endpoint_builder()
            .secret_key(SecretKey::from([62; 32]))
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        close_endpoint_bounded(ep, Duration::from_secs(2)).await;
    }

    #[tokio::test]
    #[ignore = "real sockets: side test"]
    async fn native_scope_directory_connects_business_endpoints() {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            let a = Scopes::default();
            let b = Scopes::default();
            let ka = SecretKey::from([31; 32]);
            let kb = SecretKey::from([32; 32]);
            let alpn = b"shell-mesh-side/1";
            let ea = Endpoint::builder(Minimal)
                .secret_key(ka.clone())
                .alpns(vec![alpn.to_vec()])
                .clear_ip_transports()
                .clear_relay_transports()
                .add_custom_transport(a.hub.clone())
                .path_selector(Arc::new(mesh_transport::selection::Selector::new(a.hub.clone())))
                .bind()
                .await
                .unwrap();
            let eb = Endpoint::builder(Minimal)
                .secret_key(kb.clone())
                .alpns(vec![alpn.to_vec()])
                .clear_ip_transports()
                .clear_relay_transports()
                .add_custom_transport(b.hub.clone())
                .path_selector(Arc::new(mesh_transport::selection::Selector::new(b.hub.clone())))
                .bind()
                .await
                .unwrap();
            let (writer, reader) = tokio::io::duplex(64 * 1024);
            let writer = Arc::new(Mutex::new(writer));
            let mut events = tokio::io::BufReader::new(reader);
            a.subscribe(17, writer).unwrap();
            let mut line = String::new();
            tokio::io::AsyncBufReadExt::read_line(&mut events, &mut line).await.unwrap();
            assert_eq!(serde_json::from_str::<Value>(&line).unwrap()["scopes"], json!([]));
            let scope = [9; 32];
            let text = hex::encode(scope);
            let pa = a
                .configure(&ka, &json!({"scope":text,"peers":[]}))
                .await
                .unwrap();
            loop {
                line.clear();
                tokio::io::AsyncBufReadExt::read_line(&mut events, &mut line).await.unwrap();
                let event: Value = serde_json::from_str(&line).unwrap();
                if event["scopes"].as_array().is_some_and(|scopes| !scopes.is_empty()) {
                    assert_eq!(event["scopes"][0]["scope"], text);
                    assert_eq!(event["scopes"][0]["descriptor"]["binding"], pa["binding"]);
                    break;
                }
            }
            let pb = b
                .configure(&kb, &json!({"scope":text,"peers":[]}))
                .await
                .unwrap();
            a.configure(&ka, &json!({"scope":text,"peers":[pa,pb]}))
                .await
                .unwrap();
            b.configure(&kb, &json!({"scope":text,"peers":[pa,pb]}))
                .await
                .unwrap();
            let server = eb.clone();
            let expected = ea.id();
            let task = tokio::spawn(async move {
                let conn = server.accept().await.unwrap().await.unwrap();
                assert_eq!(conn.remote_id(), expected);
                let (mut send, mut recv) = conn.accept_bi().await.unwrap();
                let mut bytes = [0; 6];
                recv.read_exact(&mut bytes).await.unwrap();
                assert_eq!(&bytes, b"native");
                send.write_all(&bytes).await.unwrap();
                send.finish().unwrap();
                conn.closed().await;
            });
            let addr = EndpointAddr::new(eb.id()).with_addrs([iroh::TransportAddr::Custom(
                mesh_transport::transport::address(scope, mesh_transport::policy::TransitPolicy::empty().digest(), *eb.id().as_bytes()),
            )]);
            let conn = ea.connect(addr, alpn).await.unwrap();
            assert_eq!(conn.remote_id(), eb.id());
            let (mut send, mut recv) = conn.open_bi().await.unwrap();
            send.write_all(b"native").await.unwrap();
            send.finish().unwrap();
            assert_eq!(recv.read_to_end(6).await.unwrap(), b"native");
            conn.close(0u32.into(), b"done");
            task.await.unwrap();
            a.remove(&json!({"scope":text})).await.unwrap();
            loop {
                line.clear();
                tokio::io::AsyncBufReadExt::read_line(&mut events, &mut line).await.unwrap();
                if serde_json::from_str::<Value>(&line).unwrap()["scopes"] == json!([]) { break; }
            }
            a.unsubscribe(17);
            assert!(a.subscriptions.lock().unwrap().is_empty());
            b.clear().await;
            ea.close().await;
            eb.close().await;
        })
        .await
        .expect("native scope side test deadline");
    }
}

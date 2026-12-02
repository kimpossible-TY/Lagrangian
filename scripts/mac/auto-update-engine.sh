#!/bin/bash
# Auto-install newest successful flow-engine build from main (any event).
set -Eeuo pipefail
export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin
REPO=kimpossible-TY/Lagrangian
SRC="$HOME/Developer/lagrangian"
STATE="$HOME/Library/Application Support/Lagrangian/last-installed-run"
STATUS="$HOME/Library/Application Support/Lagrangian/pipeline-status.json"
APP="$HOME/Applications/Lagrangian.app"
ATTEMPTS="$HOME/Library/Application Support/Lagrangian/update-attempts"

# fetch-engine rejects a symlink destination. Override with LAGRANGIAN_ENGINE_CACHE.
# The default is on the Developer SSD. Do not fall back to ~/Library/Caches,
# which is a symlink.
ENGINE_CACHE_CONFIGURED="${LAGRANGIAN_ENGINE_CACHE:-/Volumes/devSSD/Developer/.cache/lagrangian-engines}"
LOGIN_LABEL=io.github.kimpossible-ty.tinymist-flow.login
LOGIN_PLIST="$HOME/Library/LaunchAgents/${LOGIN_LABEL}.plist"

engine_cache_root() {
  local configured="$ENGINE_CACHE_CONFIGURED" resolved dev rootdev check_device=0
  if [[ ! -e "$configured" && ! -L "$configured" ]]; then
    echo "$(date) engine cache is unavailable: $configured is missing" >&2
    return 1
  fi
  if ! resolved=$(realpath "$configured"); then
    echo "$(date) engine cache is unavailable: could not resolve $configured" >&2
    return 1
  fi
  if [[ ! -d "$resolved" ]]; then
    echo "$(date) engine cache is unavailable: $resolved is not a real directory" >&2
    return 1
  fi
  # Only the Developer SSD path must be a different device from /. A custom
  # cache outside /Volumes/devSSD is accepted as a real directory.
  case "$configured" in
    /Volumes/devSSD|/Volumes/devSSD/*) check_device=1 ;;
  esac
  case "$resolved" in
    /Volumes/devSSD|/Volumes/devSSD/*) check_device=1 ;;
  esac
  if (( check_device == 1 )); then
    dev=$(stat -f %d "$resolved")
    rootdev=$(stat -f %d /)
    if [[ "$dev" == "$rootdev" ]]; then
      echo "$(date) engine cache is unavailable: $resolved is on the boot volume (is the SSD mounted?)" >&2
      return 1
    fi
  fi
  printf '%s\n' "$resolved"
}

stage() { python3 - "$STATUS" "$1" "$2" "${id:-}" "${3:-}" <<'PY'
import json,sys,time,os
p,st,state,run,msg=sys.argv[1:6]
try: d=json.load(open(p))
except Exception: d={}
if st=="detect" and state=="running": d={"project":"lagrangian","run":run,"startedAt":time.strftime("%Y-%m-%dT%H:%M:%S%z"),"stages":{}}
d.setdefault("stages",{})[st]={"state":state,"at":time.strftime("%Y-%m-%dT%H:%M:%S%z"),"message":msg}
d["run"]=run or d.get("run"); d["current"]=st; d["state"]=state; d["updatedAt"]=time.strftime("%Y-%m-%dT%H:%M:%S%z")
tmp=p+".tmp"; json.dump(d,open(tmp,"w"),ensure_ascii=False,indent=2); os.replace(tmp,p)
PY
}
# Claim at install start, after the engine-cache preflight and before download.
# A persistent, atomic claim prevents launchd relaunches (or interruption) from
# reinstalling the same run. Retry requires explicit operator action; a newer
# successful run gets an independent claim. Never infer completion from a claim.
begin_attempt() { python3 - "$ATTEMPTS" "$1" <<'PYCODE'
import json,os,sys,time
from pathlib import Path
root,run=Path(sys.argv[1]),sys.argv[2]
if not run.isdigit(): raise ValueError('Invalid run ID')
root.mkdir(mode=0o700,parents=True,exist_ok=True)
path=root/run
try: path.mkdir(mode=0o700)
except FileExistsError: sys.exit(75)
record=path/'state.json'
with record.open('x') as stream:
    json.dump({'run':run,'phase':'claimed','state':'in_progress',
               'updatedAt':time.strftime('%Y-%m-%dT%H:%M:%S%z')},stream)
    stream.flush(); os.fsync(stream.fileno())
PYCODE
}
record_attempt() { python3 - "$ATTEMPTS" "$id" "$1" "$2" "${3:-}" <<'PYCODE'
import json,os,sys,tempfile,time
from pathlib import Path
root,run,phase,state,message=sys.argv[1:]
if not run.isdigit(): raise ValueError('Invalid run ID')
path=Path(root)/run
if path.is_symlink() or not path.is_dir(): raise RuntimeError('Missing attempt claim')
try: previous=json.loads((path/'state.json').read_text())
except (OSError,ValueError): previous={}
package_verified=previous.get('packageVerified',False) or (phase=='package' and state=='verified')
package_at=previous.get('packageVerifiedAt')
if phase=='package' and state=='verified': package_at=time.strftime('%Y-%m-%dT%H:%M:%S%z')
fd,tmp=tempfile.mkstemp(prefix='.state-',dir=path)
try:
    with os.fdopen(fd,'w') as stream:
        json.dump({'run':run,'phase':phase,'state':state,'message':message,
                   'packageVerified':package_verified,'packageVerifiedAt':package_at,
                   'updatedAt':time.strftime('%Y-%m-%dT%H:%M:%S%z')},stream)
        stream.flush(); os.fsync(stream.fileno())
    os.replace(tmp,path/'state.json')
finally:
    if os.path.exists(tmp): os.unlink(tmp)
PYCODE
}
notify() { osascript -e "display notification \"$1\" with title \"Lagrangian\"" >/dev/null 2>&1 || true; }
failed() {
  local code="$1" line="$2"
  trap - ERR
  record_attempt "$CUR" failed "exit $code at updater line $line; automatic retry blocked" || true
  stage "$CUR" failed "exit $code at updater line $line" || true
  echo "$(date) install of run $id FAILED at $CUR (exit $code, line $line)"
  notify "빌드 $id 설치 실패 (로그 확인)"
  # These statuses belong exclusively to install_run's control paths.
  # Keep the original command status in the recorded failure above.
  case "$code" in 74|75|76|77) code=1 ;; esac
  exit "$code"
}
# One lsof txt block must list both this file's inode and its path.
# A missing inode, a different path, inode and path in different ftxt blocks,
# or an lsof failure or timeout is not a match. Inode is Path.stat().st_ino.
# verify_services uses this for the login pid and each preview pid.
# process_maps_binary is a thin wrapper so tests can call the same helper.
PROCESS_MAPS_PY=$(cat <<'PY'
def process_maps_binary(pid, binary):
    # Keep the caller's path spelling. Path() would collapse '//' and miss lsof.
    text=str(binary)
    if not str(pid) or not text: return False
    try: inode='i'+str(Path(text).stat().st_ino)
    except OSError: return False
    try:
        mapped=subprocess.check_output(['lsof','-a','-p',str(pid),'-d','txt','-FnDi'],text=True,timeout=15)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return False
    name='n'+text
    return any(inode in block.splitlines() and name in block.splitlines() for block in mapped.split('ftxt\n')[1:])
PY
)
process_maps_binary() {
  python3 - "$1" "$2" <<PY
${PROCESS_MAPS_PY}
import subprocess, sys
from pathlib import Path
sys.exit(0 if process_maps_binary(sys.argv[1], sys.argv[2]) else 1)
PY
}
verify_services() {
  local script
  script=$(cat <<'PY'
import hashlib,json,os,re,subprocess,sys,urllib.parse,urllib.request
from pathlib import Path
mode,app,sha,snapshot,label=sys.argv[1:]
app=Path(app); native=app/'Contents/MacOS/Lagrangian'
def run(*args):
    return subprocess.check_output([str(a) for a in args],text=True,timeout=15).strip()
def data(*args): return json.loads(run(*args))
def require(ok,message):
    if not ok: raise RuntimeError(message)
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs): return None
def http(port,path="/"):
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    with opener.open(f'http://127.0.0.1:{int(port)}{path}',timeout=3) as response:
        require(response.status==200,f'HTTP readiness failed on port {port}')
if mode=='snapshot':
    active=[]
    for profile in data(native,'--profiles')['profiles']:
        state=data(native,'--status',profile['id'])
        if state['running'] and state.get('managedByApp'):
            active.append({'id':profile['id'],'port':profile['port']})
    launcher=Path.home()/'Library/Application Support/Lagrangian/reader/bin/flow-reader'
    readers=[{'id':p['id'],'port':p['port'],'shared':bool(p.get('shared'))}
             for p in data(launcher,'--profiles')['profiles']]
    Path(snapshot).write_text(json.dumps({'previews':active,'readers':readers}))
    sys.exit(0)
manifest=json.loads((app/'Contents/Resources/release.json').read_text())
require(manifest['sourceRevision']==sha,'Installed app revision does not match selected run')
engine=app/'Contents/MacOS/flow-engine'
require(hashlib.sha256(engine.read_bytes()).hexdigest()==manifest['engineSHA256'],
        'Installed engine checksum mismatch')
# A matching process anywhere is insufficient: check the registered login PID.
login=run('launchctl','print',f'gui/{os.getuid()}/{label}')
match=re.search(r'^\s*pid = ([0-9]+)$',login,re.M)
require(match is not None,'Background login job has no PID; inspect launchd/AMFI logs')
login_pid=match.group(1)
command=run('ps','-ww','-p',login_pid,'-o','command=')
require(command==str(native)+' --background','Unexpected background login process')
# Always map the login pid onto the installed binary. The same helper checks
# each preview: one ftxt block must contain both the inode and the path.
require(process_maps_binary(login_pid, native),'Background login process does not map the installed app binary')
expected=json.loads(Path(snapshot).read_text())
for profile in expected['previews']:
    state=data(native,'--status',profile['id'])
    require(state['running'] and state.get('managedByApp'),'Preview is not running: '+profile['id'])
    require(process_maps_binary(state['pid'], engine),
            'Preview does not map the installed engine: '+profile['id'])
    http(profile['port'])
if mode=='complete':
    launcher=Path.home()/'Library/Application Support/Lagrangian/reader/bin/flow-reader'
    profiles=data(launcher,'--profiles')['profiles']
    before={p['id']:(p['port'],p['shared']) for p in expected['readers']}
    after={p['id']:(p['port'],bool(p.get('shared'))) for p in profiles}
    require(len(before)==len(expected['readers']) and len(after)==len(profiles),
            'Duplicate Reader profile during update')
    require(all(after.get(identifier)==binding for identifier,binding in before.items()),
            'Existing Reader service disappeared or changed its port or mode during update')
    require(all(shared for identifier,(_,shared) in after.items() if identifier not in before),
            'Unexpected non-shared Reader service added during update')
    for profile in profiles:
        plan=data(launcher,'--launch-plan',profile['id'])
        serve=Path(plan['arguments'][1])
        release=serve.parents[2]
        # The shared host argv omits document options. Ask its installed manager
        # for the same per-document arguments used by the shared server.
        sys.path.insert(0,str(serve.parent))
        from flow_reader.services.manager import ReaderManager
        manager=ReaderManager(launcher.parents[1])
        resolved=manager.profile(profile['id'])
        require(resolved is not None,'Reader profile missing: '+profile['id'])
        arguments=manager.document_arguments(resolved)
        require('--engine' in arguments and arguments[arguments.index('--engine')+1]==str(engine),
                'Reader engine path mismatch: '+profile['id'])
        release_manifest=json.loads((release/'release.json').read_text())
        require(release_manifest['revision']==sha,'Reader revision mismatch: '+profile['id'])
        state=data(launcher,'--status',profile['id'])
        require(state['running'] and state.get('managedByApp'),'Reader is not running: '+profile['id'])
        command=run('ps','-ww','-p',str(state['pid']),'-o','command=')
        require(str(serve) in command,'Reader is running a previous release: '+profile['id'])
        path='/d/'+urllib.parse.quote(profile['id'],safe='')+'/' if profile.get('shared') else '/'
        http(profile['port'],path)
print('Verified '+('app, engine and Reader' if mode=='complete' else 'app and engine'))
PY
)
  python3 - "$1" "$APP" "$sha" "$WT/active-previews.json" "$LOGIN_LABEL" <<PY
${PROCESS_MAPS_PY}
${script}
PY
}
# Read the login job pid into LOGIN_AGENT_PID (empty when print fails or has no pid).
# Output goes to a file: a failing print inside $(...) would inherit the install
# ERR trap (set -E) and record a false failure.
read_login_agent_pid() {
  local target="$1" rc=0 line out
  LOGIN_AGENT_PID=""
  out=$(mktemp "${TMPDIR:-/tmp}/login-agent-print.XXXXXX")
  launchctl print "$target" >"$out" 2>/dev/null || rc=$?
  if (( rc == 0 )); then
    while IFS= read -r line || [[ -n "$line" ]]; do
      if [[ "$line" =~ ^[[:space:]]*pid\ =\ ([0-9]+)$ ]]; then
        LOGIN_AGENT_PID="${BASH_REMATCH[1]}"
      fi
    done <"$out"
  fi
  rm -f "$out"
}
# Success when the job has a pid and it is not the pre-kickstart pid.
# An empty old pid means there was no process to replace.
login_agent_is_replacement() {
  local target="$1" old_pid="$2"
  read_login_agent_pid "$target"
  [[ -n "$LOGIN_AGENT_PID" ]] || return 1
  [[ -z "$old_pid" || "$LOGIN_AGENT_PID" != "$old_pid" ]]
}
# Wait up to `seconds` seconds, checking once a second. Not a spawn retry.
# The last action is a replacement-pid check, so a late spawn is not a failure.
poll_login_agent_pid() {
  local target="$1" seconds="$2" old_pid="$3" waited=0
  while (( waited < seconds )); do
    sleep 1
    waited=$((waited + 1))
    if login_agent_is_replacement "$target" "$old_pid"; then
      return 0
    fi
  done
  return 1
}
# bootout can return while launchd still reports the job. Print failure or empty
# output means unloaded. 100 checks at 0.1s is the 10s budget.
wait_login_agent_unloaded() {
  local target="$1" waited=0 rc out
  out=$(mktemp "${TMPDIR:-/tmp}/login-agent-print.XXXXXX")
  while (( waited < 100 )); do
    rc=0
    launchctl print "$target" >"$out" 2>/dev/null || rc=$?
    if (( rc != 0 )) || ! grep -q '[^[:space:]]' "$out"; then
      rm -f "$out"
      return 0
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
  rm -f "$out"
  echo "$(date) login-agent still loaded after 10s; not bootstrapping $target" >&2
  return 1
}
login_restart_failed() {
  local uid="$1" plist="$2"
  echo "$(date) login-agent spawn failed after kickstart -k, a second kickstart, and bootout/enable/bootstrap (inspect launchd/AMFI logs)" >&2
  echo "$(date) RECOVERY: launchctl enable gui/${uid}/${LOGIN_LABEL} && launchctl bootstrap gui/${uid} '${plist}'" >&2
  return 1
}
# bootout, wait until unloaded, enable, bootstrap. One full-cycle retry.
# A still-loaded job is not bootstrapped. The final bootstrap failure is returned.
bootstrap_login_agent() {
  local target="$1" plist="$2" uid="$3" attempt
  if [[ ! -f "$plist" ]]; then
    echo "$(date) login-agent plist missing or invalid: $plist" >&2
    return 1
  fi
  if ! plutil -lint -s "$plist"; then
    echo "$(date) login-agent plist missing or invalid: $plist" >&2
    return 1
  fi
  attempt=0
  while (( attempt < 2 )); do
    attempt=$((attempt + 1))
    launchctl bootout "$target" || true
    if ! wait_login_agent_unloaded "$target"; then
      return 1
    fi
    if ! launchctl enable "$target"; then
      echo "$(date) login-agent enable returned non-zero (attempt ${attempt}/2)" >&2
      if (( attempt < 2 )); then
        continue
      fi
      return 1
    fi
    if launchctl bootstrap "gui/${uid}" "$plist"; then
      return 0
    fi
    echo "$(date) login-agent bootstrap returned non-zero (attempt ${attempt}/2)" >&2
  done
  return 1
}
# kickstart -k can lose a newly signed login agent to a Launch Constraint
# Violation. The previous pid must not satisfy the check. Worst case is about
# 50s: initial sleep 3, poll 10, poll 5, an unload wait of up to 10s on each
# of two bootstrap cycles, poll 5 after bootstrap, then one kickstart without
# -k and poll 5. verify_services still checks the PID, command line, and
# binary inode.
restart_login_agent() {
  local uid target plist old_pid
  uid=$(id -u)
  target="gui/${uid}/${LOGIN_LABEL}"
  plist="$LOGIN_PLIST"
  read_login_agent_pid "$target"
  old_pid="$LOGIN_AGENT_PID"

  launchctl kickstart -k "$target" || echo "$(date) login-agent kickstart -k returned non-zero; waiting for spawn"
  sleep 3
  if login_agent_is_replacement "$target" "$old_pid"; then
    return 0
  fi
  echo "$(date) login-agent has no replacement pid after kickstart -k; polling up to 10s"
  if poll_login_agent_pid "$target" 10 "$old_pid"; then
    return 0
  fi

  echo "$(date) login-agent still has no replacement pid; kickstart without -k"
  launchctl kickstart "$target" || echo "$(date) login-agent kickstart without -k returned non-zero"
  if poll_login_agent_pid "$target" 5 "$old_pid"; then
    return 0
  fi

  echo "$(date) login-agent still has no replacement pid; bootout/enable/bootstrap"
  if ! bootstrap_login_agent "$target" "$plist" "$uid"; then
    login_restart_failed "$uid" "$plist" || true
    return 1
  fi
  if poll_login_agent_pid "$target" 5 "$old_pid"; then
    return 0
  fi

  echo "$(date) login-agent still has no replacement pid after bootstrap; kickstart without -k"
  launchctl kickstart "$target" || echo "$(date) login-agent kickstart without -k returned non-zero"
  if poll_login_agent_pid "$target" 5 "$old_pid"; then
    return 0
  fi

  login_restart_failed "$uid" "$plist" || true
  return 1
}
# Failed or malformed lookups are deliberately inconclusive during an active step.
newer_success_run() {
  local current="$1" latest
  latest=$(gh run list -R "$REPO" -w flow-engine.yml -b main -s success -L 1 --json databaseId -q '.[] | .databaseId') || return 1
  [[ "$latest" =~ ^[0-9]+$ ]] || return 1
  (( 10#$latest > 10#$current )) || return 1
  printf '%s\n' "$latest"
}
supersede_run() {
  local newer="$1"
  trap - ERR
  record_attempt "$CUR" superseded "Newer successful run $newer"
  stage "$CUR" superseded "Newer successful run $newer"
  echo "$(date) run $id superseded by $newer"
  exit 77
}
check_superseded() {
  local newer
  if newer=$(newer_success_run "$1"); then supersede_run "$newer"; fi
}
# Each shell layer forwards TERM even for INT/HUP: non-interactive background
# shells inherit ignored INT. Ignore further signals while waiting for cleanup.
forward_install_signal() {
  local child="$1" code="$2"
  if (( signal_cleanup_started != 0 )); then return; fi
  signal_cleanup_started=1
  trap '' TERM INT HUP
  if [[ -n "$child" ]]; then
    kill -TERM "$child" 2>/dev/null || true
    # The original wait returned early to run this trap. Wait again to reap.
    wait "$child" || true
  fi
  trap - TERM INT HUP
  exit "$code"
}
# The supervisor is the step's direct parent and owns the entire cancellation.
run_interruptible_step() {
  local current="$1" output="$2" rc=0 marker="$WT/superseded-run" shell_function=0
  local sup='' signal_cleanup_started=0
  shift 2
  rm -f "$marker"
  if declare -F "$1" >/dev/null; then shell_function=1; export -f "$1"; export APP; fi
  if declare -F gh >/dev/null; then export -f gh; fi
  export -f newer_success_run
  export REPO
  trap 'forward_install_signal "${sup:-$!}" 143' TERM
  trap 'forward_install_signal "${sup:-$!}" 130' INT
  trap 'forward_install_signal "${sup:-$!}" 129' HUP
  python3 - "$current" "$output" "$marker" "$shell_function" "$@" <<'PYCODE' &
import os, signal, subprocess, sys, tempfile, time
from pathlib import Path

current, output, marker, shell_function = sys.argv[1:5]
command = sys.argv[5:]
if shell_function == '1': command = ['bash', '-c', '"$@"', 'updater-step', *command]
interval = float(os.environ.get('LAGRANGIAN_SUPERSEDE_POLL_SECONDS', '30'))
proc = query = None
known = set()
spawning = False
first_signal = None

def result():
    code = proc.returncode
    return code if code >= 0 else 128 - code

def signal_group(pid, sig):
    try: os.killpg(pid, sig)
    except ProcessLookupError: pass

def stop_query(query):
    signal_group(query.pid, signal.SIGKILL)
    query.wait(timeout=2)

def query_newer():
    global query, spawning
    with tempfile.TemporaryFile(mode='w+') as out:
        spawning = True
        query = subprocess.Popen(['bash', '-c', 'newer_success_run "$1"', '_', current],
                                 stdout=out, stderr=subprocess.DEVNULL, start_new_session=True)
        spawning = False
        if first_signal is not None: shutdown(first_signal, None, deferred=True)
        deadline = time.monotonic() + 15
        while query.poll() is None:
            if proc.poll() is not None or time.monotonic() >= deadline:
                stop_query(query)
                query = None
                return None
            time.sleep(0.1)
        code = query.returncode
        query = None
        if code != 0: return None
        out.seek(0)
        value = out.read().strip()
        return value or None

def discover():
    try:
        lines = subprocess.check_output(['ps', '-A', '-o', 'pid=,ppid=,pgid='], text=True, timeout=2).splitlines()
    except (OSError, subprocess.SubprocessError) as exc:
        print('process discovery failed:', exc, file=sys.stderr)
        return
    pairs = [tuple(map(int, line.split())) for line in lines if len(line.split()) == 3]
    changed = True
    while changed:
        added = {pid for pid, ppid, pgid in pairs if ppid in known or pgid == proc.pid} - known
        changed = bool(added)
        known.update(added)

def send(sig):
    proc.poll()
    signal_group(proc.pid, sig)
    for pid in known:
        try: os.kill(pid, sig)
        except ProcessLookupError: pass

def gone():
    proc.poll()  # reap the direct child before checking its process group
    for pid in known:
        try: os.kill(pid, 0)
        except ProcessLookupError: continue
        return False
    try: os.killpg(proc.pid, 0)
    except ProcessLookupError: return True
    return False

def terminate_step():
    send(signal.SIGTERM)
    deadline = time.monotonic() + 1
    while time.monotonic() < deadline:
        discover()
        send(signal.SIGTERM)
        time.sleep(0.05)
    discover()
    send(signal.SIGKILL)
    proc.wait(timeout=2)

def shutdown(signum, frame, deferred=False):
    global first_signal
    if first_signal is not None and not deferred: return
    first_signal = signum
    # Popen can be interrupted before assigning its returned child. Finish
    # publishing that child before cleanup, without letting a second signal
    # replace the first or reenter cleanup. No main-loop lock is held here.
    if spawning: return
    if query is not None:
        try: stop_query(query)
        except (OSError, subprocess.SubprocessError) as exc:
            print('signal query cleanup failed:', exc, file=sys.stderr)
    try:
        if proc is not None:
            discover()
            terminate_step()
    except (OSError, subprocess.SubprocessError) as exc:
        print('signal cleanup failed:', exc, file=sys.stderr)
    finally:
        if proc is not None:
            try:
                send(signal.SIGKILL)
                proc.wait(timeout=2)
            except (OSError, subprocess.SubprocessError) as exc:
                print('signal cleanup retry failed:', exc, file=sys.stderr)
    sys.exit(128 + first_signal)

for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, shutdown)
with open(output, 'w') as out:
    spawning = True
    proc = subprocess.Popen(command, start_new_session=True, stdout=out)
    known.add(proc.pid)
    spawning = False
    if first_signal is not None: shutdown(first_signal, None, deferred=True)

while True:
    deadline = time.monotonic() + max(0, interval)
    while time.monotonic() < deadline:
        if proc.poll() is not None: sys.exit(result())
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))
    if proc.poll() is not None: sys.exit(result())
    newer = query_newer()
    if proc.poll() is not None: sys.exit(result())
    if newer is None: continue
    completed = None
    try:
        discover()
        completed = proc.poll()
        if completed is None:
            Path(marker).write_text(newer + '\n')
        terminate_step()
        deadline = time.monotonic() + 2
        while not gone():
            if time.monotonic() >= deadline: raise TimeoutError('step processes did not exit')
            time.sleep(0.05)
    except (OSError, subprocess.SubprocessError, TimeoutError) as exc:
        print('supervisor cleanup failed:', exc, file=sys.stderr)
        try:
            send(signal.SIGKILL)
            proc.wait(timeout=2)
        except (OSError, subprocess.SubprocessError) as cleanup_exc:
            print('supervisor cleanup retry failed:', cleanup_exc, file=sys.stderr)
        try: Path(marker).unlink(missing_ok=True)
        except OSError as marker_exc:
            print('supervisor marker removal failed:', marker_exc, file=sys.stderr)
        # Preserve a failed step's status, but never report success when
        # cleanup or confirmation failed.
        sys.exit(result() if completed not in (None, 0) else 1)
    sys.exit(77 if completed is None else result())
PYCODE
  sup=$!
  wait "$sup" || rc=$?
  trap - TERM INT HUP
  if [[ "$rc" == 77 && -s "$marker" ]]; then
    supersede_run "$(cat "$marker")"
  fi
  return "$rc"
}

install_run_body() {
# The parent clears errexit only while it captures this status. Turn it back
# on so a failed command still runs the ERR trap instead of continuing.
set -Eeuo pipefail
local id="$1" cache claim_rc=0
# Preflight outside the ERR trap. A failing command substitution under set -E
# runs failed() twice; reuse this path for fetch-engine --dest.
if ! cache=$(engine_cache_root); then
  echo "$(date) engine cache is unavailable; skipping the claim for run $id and retrying later"
  return 74
fi
# This conditional wraps only the claim helper, not install_run: ERR/errexit
# must remain enabled for every actual installation/verification command.
# The claim is taken here, after the cache preflight and before download.
begin_attempt "$id" || claim_rc=$?
if [[ "$claim_rc" == 75 ]]; then
  echo "$(date) run $id already attempted; automatic reinstall blocked (inspect update-attempts)"
  return 75
fi
if [[ "$claim_rc" != 0 ]]; then
  # The parent dedupes the notification. This subshell cannot remember LAST_*.
  echo "$(date) run $id claim failed with exit $claim_rc (permissions or invalid id); no claim was recorded"
  return 76
fi
CUR=detect
trap 'failed "$?" "$LINENO"' ERR
echo "$(date) new run $id"
notify "새 빌드 $id 발견, 설치 시작"
stage detect running
stage detect done
CUR=download
sha=$(gh run view "$id" -R "$REPO" --json headSha -q .headSha)
WT=$(mktemp -d /tmp/lagrangian-run-XXXXXX)
git -C "$SRC" fetch -q origin
git -C "$SRC" worktree add -q --detach "$WT" "$sha"
cleanup_wt() { git -C "$SRC" worktree remove --force "$WT" 2>/dev/null || rm -rf "$WT"; git -C "$SRC" worktree prune; }
trap cleanup_wt EXIT
cd "$WT"
stage download running
run_interruptible_step "$id" "$WT/engine-output" python3 scripts/flow-app.py fetch-engine --run-id "$id" --dest "$cache/$id"
engine=$(cat "$WT/engine-output")
run_interruptible_step "$id" "$WT/reader-output" python3 scripts/fetch-reader-bundle.py --run-id "$id"
reader=$(cat "$WT/reader-output")
echo "$(date) run $id sha $sha reader bundle $reader"
check_superseded "$id"
stage download done; CUR=package; stage package running
run_interruptible_step "$id" "$WT/build-output" python3 scripts/flow-app.py build --engine "$engine"
app=$(tail -1 "$WT/build-output")
check_superseded "$id"
verify_services snapshot
python3 scripts/flow-app.py install "$app"
python3 scripts/flow-app.py verify "$APP" >/dev/null
# Package replacement is durable but does NOT mean activation succeeded.
record_attempt package verified "App files verified; activation and Reader readiness still pending"
stage package done; CUR=restart; stage restart running
restart_login_agent
verify_services engine
echo "$(date) restarted background app"
stage restart done; CUR=reader; stage reader running
READER_SRC="$reader" "$HOME/Library/Application Support/Lagrangian/refresh-reader-engine.sh"
verify_services complete
stage reader done; CUR=done
record_attempt reader verified "App, engine and Reader readiness passed"
# Commit only after engine, background app and Reader checks all passed.
# Keep the existing marker on every failure; replace a complete file atomically.
python3 - "$STATE" "$id" <<'PY'
import os,sys,tempfile
from pathlib import Path
path=Path(sys.argv[1]); temporary=None
try:
    fd,temporary=tempfile.mkstemp(prefix=path.name+'.',dir=path.parent)
    with os.fdopen(fd,'w') as stream:
        stream.write(sys.argv[2]+'\n'); stream.flush(); os.fsync(stream.fileno())
    os.replace(temporary,path)
finally:
    if temporary and os.path.exists(temporary): os.unlink(temporary)
PY
record_attempt complete done "Successful installed-run marker committed"
echo "$(date) installed run $id"
stage done done
notify "빌드 $id 설치 완료"

}

install_run() {
  local inst='' rc=0 signal_cleanup_started=0
  trap 'forward_install_signal "${inst:-$!}" 143' TERM
  trap 'forward_install_signal "${inst:-$!}" 130' INT
  trap 'forward_install_signal "${inst:-$!}" 129' HUP
  # A background function already runs in one subshell. An extra subshell
  # wrapper would receive TERM instead of the body that waits for the step.
  install_run_body "$@" &
  inst=$!
  wait "$inst" || rc=$?
  trap - TERM INT HUP
  return "$rc"
}

# One iteration returns immediately after a successful watch so selection is
# refreshed before installation. Errors and idle iterations use the normal delay.
watch_iteration() {
  local running queued success installed rc id
  NEXT_DELAY=60
  if ! running=$(gh run list -R "$REPO" -w flow-engine.yml -b main -s in_progress -L 1 --json databaseId -q '.[] | .databaseId'); then
    echo "$(date) could not look up in-progress runs; retrying"
    return
  fi
  if ! queued=$(gh run list -R "$REPO" -w flow-engine.yml -b main -s queued -L 1 --json databaseId -q '.[] | .databaseId'); then
    echo "$(date) could not look up queued runs; retrying"
    return
  fi
  if ! success=$(gh run list -R "$REPO" -w flow-engine.yml -b main -s success -L 1 --json databaseId -q '.[] | .databaseId'); then
    echo "$(date) could not look up successful runs; retrying"
    return
  fi
  installed=$(cat "$STATE" 2>/dev/null || true)
  # Reject malformed responses rather than risking an unintended install.
  if [[ ( -n "$running" && ! "$running" =~ ^[0-9]+$ ) || ( -n "$queued" && ! "$queued" =~ ^[0-9]+$ ) || ( -n "$success" && ! "$success" =~ ^[0-9]+$ ) || ( -n "$installed" && ! "$installed" =~ ^[0-9]+$ ) ]]; then
    echo "$(date) invalid run ID or installed marker; retrying"
    return
  fi
  running=$((10#${running:-0})); queued=$((10#${queued:-0}))
  success=$((10#${success:-0})); installed=$((10#${installed:-0}))
  if (( queued > running )); then running="$queued"; fi
  if [[ -n "${LAST_WATCHED:-}" ]] && (( LAST_WATCHED > success && LAST_WATCHED > installed && running <= LAST_WATCHED )); then
    if (( ${LAST_WATCHED_WAIT:-0} < 6 )); then
      LAST_WATCHED_WAIT=$((${LAST_WATCHED_WAIT:-0} + 1))
      NEXT_DELAY=5
      return
    fi
    # A stale active listing must not immediately restart the same watch and
    # reset the retry budget before the older success can be considered.
    if (( running == LAST_WATCHED )); then running=0; fi
    LAST_WATCHED=""; LAST_WATCHED_WAIT=0
  elif [[ -n "${LAST_WATCHED:-}" ]] && (( LAST_WATCHED <= success || LAST_WATCHED <= installed )); then
    LAST_WATCHED=""; LAST_WATCHED_WAIT=0
  fi
  if (( running > installed && running > success )); then
    echo "$(date) watching run $running"
    if gh run watch "$running" -R "$REPO" --exit-status; then
      echo "$(date) run $running succeeded; checking for newer runs"
      LAST_WATCHED="$running"
      LAST_WATCHED_WAIT=0
      NEXT_DELAY=0
    else
      echo "$(date) watch for run $running failed or run did not succeed; retrying detection"
    fi
  elif (( success > installed )); then
    LAST_WATCHED=""; LAST_WATCHED_WAIT=0
    if [[ -e "$ATTEMPTS/$success" || -L "$ATTEMPTS/$success" ]]; then
      # Keep the failure and its last phase visible. Do not reset pipeline status,
      # show another notification, or retry package replacement automatically.
      if [[ "${LAST_BLOCKED:-}" != "$success" ]]; then
        echo "$(date) run $success already attempted; automatic reinstall blocked"
        LAST_BLOCKED="$success"
      fi
      return
    fi
    # 76 is a claim error. Any other non-zero status is fatal: failed() already
    # ran inside the install subshell, and that status must still stop the updater.
    # install_run's own preflight is the cache check before begin_attempt.
    # `cmd || rc=$?` would suppress the subshell ERR trap and could continue
    # after a failed install, including writing last-installed-run.
    rc=0
    set +e
    install_run "$success"
    rc=$?
    set -e
    if [[ "$rc" == 76 ]]; then
      if [[ "${LAST_CLAIM_ERROR:-}" != "$success" ]]; then
        echo "$(date) run $success claim failed (permissions or invalid id); no claim was recorded"
        id="$success"
        stage detect failed "claim failed (permissions or invalid id); no claim was recorded" || true
        notify "빌드 $success 클레임 실패" || true
        LAST_CLAIM_ERROR="$success"
      fi
      NEXT_DELAY=60
      return 0
    fi
    case "$rc" in
      0|77) NEXT_DELAY=0 ;;
      74|75) NEXT_DELAY=60 ;;
      *) return "$rc" ;;
    esac
  fi
}

main() {
  while true; do
    watch_iteration
    if (( NEXT_DELAY > 0 )); then sleep "$NEXT_DELAY"; fi
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi

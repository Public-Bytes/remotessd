import { useState } from "react";
import { api, ApiError, type Member, type MemberRequest } from "../api";
import { Link } from "../App";
import { Icon, Modal, fmtDate, toast, useAsync } from "../ui";

// Team members (Team plan, owner only). Each member signs in with their own email and lands in this drive.
// The owner has one of the seats, so the drive takes seats - 1 members.
export function Members() {
  const m = useAsync(() => api.members(), []);
  const [email, setEmail] = useState("");
  const [working, setWorking] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const d = m.data;
  const used = d ? Math.min(d.members.length, d.room) + 1 : 0;
  const full = !!d && d.members.length >= d.room;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    setWorking(true); setErr(null);
    try { await api.addMember(email.trim()); toast(`Added ${email.trim()}`); setEmail(""); m.reload(); }
    catch (x) { setErr(x instanceof ApiError ? x.message : "Couldn't add them. Check your connection and try again."); }
    finally { setWorking(false); }
  };

  // Kept in state: confirming takes the id out of the address, and the card stays to show the result.
  const [confirmId, setConfirmId] = useState(new URLSearchParams(location.search).get("confirm"));
  return (
    <div className="page">
      {confirmId && <ConfirmRequest id={confirmId} onDone={() => { history.replaceState(null, "", "/members"); m.reload(); }} onClose={() => setConfirmId(null)} />}
      <div className="page-head"><h1>Members</h1>{d && d.plan === "team" && <span className="pill" data-testid="seats">{used} of {d.seats} seats used</span>}</div>
      <p className="muted">People you add sign in with their own email address and work in this drive. They get their own agent keys, and they can't see billing or restore the whole drive. You count as one seat.</p>
      {m.error && <div className="notice err">{String(m.error.message || m.error)}</div>}
      {d && d.plan !== "team" && <div className="notice">Members need the Team plan. <Link to="/billing?plan=team">See plans</Link></div>}
      {d && d.plan === "team" && (
        <form className="card row wrap" onSubmit={add}>
          <input className="grow" type="email" placeholder="name@company.com" value={email} onChange={(e) => setEmail(e.target.value)}
            autoCapitalize="off" spellCheck={false} aria-label="Email address" disabled={full} data-testid="member-email" />
          <button className="primary" disabled={working || full || !email.trim()}><Icon n="plus" />{working ? "Adding…" : "Add member"}</button>
          {full && <span className="tiny" style={{ flexBasis: "100%" }}>All seats are used. <Link to="/billing">Add seats in Billing</Link> to add more people.</span>}
          {err && <div className="notice err" style={{ flexBasis: "100%" }}>{err}</div>}
        </form>
      )}
      <div className="card flush">
        <div className="keyrow"><Icon n="user" /><div className="grow"><div style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{d?.owner}</div><div className="tiny">Owner</div></div></div>
        {m.loading && !d ? <div className="empty">Loading…</div> : d?.members.map((x) => (
          <div className="keyrow" key={x.email} data-member={x.email}>
            <Icon n="user" />
            <div className="grow"><div style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{x.email}</div><div className="tiny">Added {fmtDate(x.added)}</div></div>
            {x.active ? <span className="pill ok">Member</span> : <span className="pill off">No seat</span>}
            <button className="danger" onClick={() => setRemoving(x)}>Remove</button>
          </div>
        ))}
      </div>
      {d && d.members.some((x) => !x.active) && <p className="tiny">Members marked "No seat" can't sign in to this drive until you add seats or remove someone.</p>}
      {removing && (
        <Modal title={`Remove ${removing.email}?`} onClose={() => setRemoving(null)}>
          <p className="muted">They lose access at once, and so do the agent keys they made for this drive. Files they saved stay in the drive.</p>
          <div className="acts"><button onClick={() => setRemoving(null)}>Cancel</button>
            <button className="destructive" onClick={async () => {
              try { await api.removeMember(removing.email); toast(`Removed ${removing.email}`); } catch (e) { toast(e instanceof ApiError ? e.message : "Couldn't remove them"); }
              setRemoving(null); m.reload();
            }}>Remove</button></div>
        </Modal>
      )}
    </div>
  );
}

// Opened from the link an agent gave its person (POST /api/members/request): the list the agent asked to add,
// added only when the owner confirms here.
function ConfirmRequest({ id, onDone, onClose }: { id: string; onDone: () => void; onClose: () => void }) {
  const q = useAsync(() => api.memberRequest(id), [id]);
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState<MemberRequest | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const decide = async (confirm: boolean) => {
    setWorking(true); setErr(null);
    try {
      const r = await api.decideMemberRequest(id, confirm);
      if (!confirm) { toast("Dismissed. Nobody was added."); onDone(); onClose(); return; }
      setResult(r); onDone();
    } catch (x) { setErr(x instanceof ApiError ? x.message : "Couldn't reach remoteSSD. Check your connection and try again."); }
    finally { setWorking(false); }
  };
  if (result) return (
    <section className="card stack" data-testid="request-result">
      <h2>Added {result.added?.length || 0} {result.added?.length === 1 ? "person" : "people"}</h2>
      {!!result.added?.length && <p className="muted small">Each one gets an email invitation and can sign in now.</p>}
      {!!result.skipped?.length && <div className="notice">Not added:<ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
        {result.skipped.map((x) => <li key={x.email}>{x.email}: {x.reason}</li>)}</ul></div>}
      <div><button onClick={onClose}>Close</button></div>
    </section>
  );
  if (q.error) return <div className="notice err">{q.error instanceof ApiError ? q.error.message : "Couldn't load the request."}</div>;
  const r = q.data;
  if (!r) return <section className="card">Loading the request…</section>;
  if (r.status !== "pending") return <div className="notice">This request was {r.status === "expired" ? "not confirmed in time and has expired" : `already ${r.status}`}. Ask your agent to send a new one if you still want to add people.</div>;
  const free = Math.max(0, (r.room || 0) - (r.used || 0));
  return (
    <section className="card stack" data-testid="member-request">
      <h2>{r.by === "you" ? "Add these people?" : `${r.by} asked to add ${r.emails.length} ${r.emails.length === 1 ? "person" : "people"}`}</h2>
      <p className="muted small">They'll be able to open this drive, make their own agent keys, and change any file. Each one gets an email invitation.</p>
      <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: "anywhere" }}>{r.emails.map((e) => <li key={e}>{e}</li>)}</ul>
      {r.emails.length > free && <div className="notice">{free === 0 ? "No seats are free, so nobody can be added." : `Only ${free} ${free === 1 ? "seat is" : "seats are"} free, so the first ${free} will be added.`} <Link to="/billing">Add seats in Billing</Link></div>}
      {err && <div className="notice err">{err}</div>}
      <div className="row wrap">
        <button className="primary" disabled={working || free === 0} onClick={() => decide(true)}>{working ? "Adding…" : `Add ${Math.min(free, r.emails.length)} ${Math.min(free, r.emails.length) === 1 ? "person" : "people"}`}</button>
        <button disabled={working} onClick={() => decide(false)}>Dismiss</button>
      </div>
    </section>
  );
}

import React from 'react';
import { api, json } from '../api';
import { useAuth } from '../auth';
import { ErrorState, Loading } from './States';

export default function WorkspaceAccess() {
  const { user } = useAuth();
  const [members, setMembers] = React.useState([]);
  const [invitations, setInvitations] = React.useState([]);
  const [staff, setStaff] = React.useState([]);
  const [email, setEmail] = React.useState('');
  const [staffId, setStaffId] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [saved, setSaved] = React.useState('');
  const [inviteUrl, setInviteUrl] = React.useState('');
  const owner = user?.role === 'owner';

  const load = React.useCallback(async () => {
    setLoading(true); setError('');
    try {
      const [memberData, staffData, invitationData] = await Promise.all([api('/members'), api('/staff'), api('/members/invitations')]);
      setMembers(memberData.members); setStaff(staffData.staff); setInvitations(invitationData.invitations);
      setStaffId(current => current || staffData.staff.find(person => person.active)?.id || '');
    } catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, []);
  React.useEffect(() => { if (owner) load(); }, [owner, load]);

  async function addMember(event) {
    event.preventDefault(); setBusy(true); setError(''); setSaved('');
    try {
      const result = await api('/members/invitations', json('POST', { email, role: 'staff', staffId }));
      setEmail(''); setInviteUrl(result.inviteUrl); setSaved('Invitation created. Share this one-time link with the invited person.'); await load();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function remove(member) {
    if (!window.confirm(`Remove ${member.name} from this salon workspace?`)) return;
    setError(''); setSaved('');
    try { await api(`/members/${member.id}`, { method: 'DELETE' }); setSaved('Workspace access removed.'); await load(); }
    catch (e) { setError(e.message); }
  }
  async function revoke(invitation) {
    try { await api(`/members/invitations/${invitation.id}`, { method: 'DELETE' }); setInviteUrl(''); setSaved('Invitation revoked.'); await load(); }
    catch (e) { setError(e.message); }
  }

  if (!owner) return null;
  return <section className="settings-card workspace-access">
    <div className="settings-card-title"><div><b>Workspace access</b><small>Invitations are salon-specific, expire after seven days and never create a new salon workspace.</small></div></div>
    {loading ? <Loading label="Loading workspace members"/> : error && !members.length ? <ErrorState error={error} retry={load}/> : <>
      <div className="workspace-member-list">{members.map(member => <div className="workspace-member" key={member.id}><span><b>{member.name}</b><small>{member.email}</small></span><span className="badge">{member.role}{member.staff_name ? ` · ${member.staff_name}` : ''}</span>{member.role !== 'owner' && <button type="button" className="quiet-button" onClick={() => remove(member)}>Remove access</button>}</div>)}</div>
      <div className="workspace-member-list">{invitations.map(invitation => <div className="workspace-member" key={invitation.id}><span><b>{invitation.email}</b><small>Invite expires {new Date(invitation.expires_at).toLocaleDateString()}</small></span><span className="badge">Pending {invitation.role}</span><button type="button" className="quiet-button" onClick={() => revoke(invitation)}>Revoke</button></div>)}</div>
      <form className="form-stack modal-form" onSubmit={addMember}>
        <h3>Invite a team member</h3>
        <label>Email address<input type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required/></label>
        <label>Staff profile<select value={staffId} onChange={event => setStaffId(event.target.value)} required><option value="">Choose profile</option>{staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
        {error && <div className="form-error" role="alert">{error}</div>}{saved && <div className="form-success" role="status">{saved}</div>}
        <button className="primary" disabled={busy || !staffId}>{busy ? 'Creating invitation…' : 'Create staff invitation link'}</button>
        {inviteUrl && <div className="invite-share" role="status"><label>One-time invitation link<input readOnly value={inviteUrl}/></label><button type="button" className="secondary" onClick={async () => { await navigator.clipboard.writeText(inviteUrl); setSaved('Invitation link copied.'); }}>Copy link</button></div>}
      </form>
    </>}
  </section>;
}

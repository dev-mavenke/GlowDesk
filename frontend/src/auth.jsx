import React from 'react';
import { api, json } from './api';
import { authClient } from './neon-auth';
import { createNeonAccount, isVerifiedNeonUser } from './authFlows';

const AuthContext = React.createContext(null);
export function AuthProvider({ children }) {
  const [user, setUser] = React.useState(null);
  const [workspaces, setWorkspaces] = React.useState([]);
  const [workspaceSetup, setWorkspaceSetup] = React.useState(null);
  const [verificationPending, setVerificationPending] = React.useState(null);
  const [loading, setLoading] = React.useState(Boolean(authClient || localStorage.getItem('glowdesk_token')));
  React.useEffect(() => {
    let active = true;
    const restore = async () => {
      try {
        const session = authClient ? await authClient.getSession() : null;
        if (session?.data?.session) {
          if (session.data.user && !isVerifiedNeonUser(session.data.user)) {
            setVerificationPending({ email: session.data.user.email || '' });
            await authClient.signOut().catch(() => {});
            return;
          }
          try {
            const data = await api('/auth/me');
            if (active) setUser(data.user);
            const workspaceData = await api('/auth/workspaces');
            if (active) setWorkspaces(workspaceData.workspaces);
          } catch (error) {
            if (error.code === 'EMAIL_NOT_VERIFIED' && active) {
              setVerificationPending({ email: session.data.user?.email || '' });
              await authClient.signOut().catch(() => {});
              return;
            }
            if (error.status === 403 && error.message === 'No business access' && localStorage.getItem('glowdesk_business_id')) {
              localStorage.removeItem('glowdesk_business_id');
              const data = await api('/auth/me');
              if (active) setUser(data.user);
              const workspaceData = await api('/auth/workspaces');
              if (active) setWorkspaces(workspaceData.workspaces);
              return;
            }
            if (error.status === 403 && error.message === 'No business access' && active) {
              setWorkspaceSetup({ name: session.data.user?.name || '', email: session.data.user?.email || '' });
            } else throw error;
          }
        } else if (localStorage.getItem('glowdesk_token')) {
          let data;
          try { data = await api('/auth/me'); }
          catch (error) { if (error.status === 403 && error.message === 'No business access' && localStorage.getItem('glowdesk_business_id')) { localStorage.removeItem('glowdesk_business_id'); data = await api('/auth/me'); } else throw error; }
          if (active) setUser(data.user);
          const workspaceData = await api('/auth/workspaces');
          if (active) setWorkspaces(workspaceData.workspaces);
        }
      } catch { localStorage.removeItem('glowdesk_token'); }
      finally { if (active) setLoading(false); }
    };
    restore();
    return () => { active = false; };
  }, []);
  React.useEffect(() => { const clear = () => setUser(null); window.addEventListener('glowdesk:unauthorized', clear); return () => window.removeEventListener('glowdesk:unauthorized', clear); }, []);
  const authenticate = async (path, values) => {
    const data = await api(path, json('POST', values));
    localStorage.setItem('glowdesk_token', data.token);
    localStorage.removeItem('glowdesk_business_id');
    const current = await api('/auth/me');
    setUser(current.user);
    const workspaceData = await api('/auth/workspaces');
    setWorkspaces(workspaceData.workspaces);
  };
  const finishWorkspaceSetup = async values => {
    if (!authClient) throw new Error('Neon Auth is not configured.');
    const data = await api('/auth/register-neon', json('POST', { name: values.name, businessName: values.businessName }));
    localStorage.removeItem('glowdesk_token');
    setUser(data.user);
    setWorkspaces([{ id: data.user.businessId, name: data.user.business_name, slug: data.user.business_slug, role: data.user.role }]);
    setWorkspaceSetup(null);
    return data;
  };
  const register = async values => {
    if (!authClient) throw new Error('Email verification requires Neon Auth. Configure VITE_NEON_AUTH_URL to continue.');
    let signedUpUser;
    try { signedUpUser = await createNeonAccount(authClient, values, `${window.location.origin}/verify-email`); }
    catch (error) { throw new Error(error.message || 'Could not create your account'); }
    if (!isVerifiedNeonUser(signedUpUser)) {
      const email = signedUpUser?.email || values.email;
      setVerificationPending({ email });
      await authClient.signOut().catch(() => {});
      return { needsVerification: true };
    }
    const session = await authClient.getSession();
    if (session.error || !session.data?.session?.token || !session.data?.user) throw new Error(session.error?.message || 'Account created, but no current user session was returned. Sign in to continue.');
    await finishWorkspaceSetup({ name: values.name, businessName: values.businessName });
  };
  const login = async values => {
    if (!authClient) return authenticate('/auth/login', values);
    const result = await authClient.signIn.email({ email: values.email, password: values.password });
    if (result.error) {
      const reason = `${result.error.code || ''} ${result.error.message || ''}`;
      if (/email.?not.?verified|verification required|verify your email/i.test(reason)) {
        setVerificationPending({ email: values.email });
        return { needsVerification: true };
      }
      throw new Error(result.error.message || 'Email or password is incorrect');
    }
    const session = await authClient.getSession();
    if (session.data?.user?.emailVerified === false) {
      setVerificationPending({ email: session.data.user.email || values.email });
      await authClient.signOut().catch(() => {});
      return { needsVerification: true };
    }
    try {
      const data = await api('/auth/me');
      setUser(data.user);
      const workspaceData = await api('/auth/workspaces');
      setWorkspaces(workspaceData.workspaces);
      setWorkspaceSetup(null);
    } catch (error) {
      const session = await authClient.getSession();
      if (error.code === 'EMAIL_NOT_VERIFIED') {
        setVerificationPending({ email: session.data?.user?.email || values.email });
        await authClient.signOut().catch(() => {});
        return { needsVerification: true };
      }
      if (error.status === 403 && error.message === 'No business access' && session.data?.user) {
        setWorkspaceSetup({ name: session.data.user.name || '', email: session.data.user.email || values.email });
        return { needsWorkspace: true };
      }
      throw error;
    }
  };
  const logout = async () => {
    if (authClient) await authClient.signOut().catch(() => {});
    localStorage.removeItem('glowdesk_token');
    localStorage.removeItem('glowdesk_business_id');
    setUser(null);
    setWorkspaces([]);
    setWorkspaceSetup(null);
    setVerificationPending(null);
  };
  const switchWorkspace = id => { localStorage.setItem('glowdesk_business_id', id); window.location.reload(); };
  const clearVerificationPending = () => setVerificationPending(null);
  return <AuthContext.Provider value={{ user, workspaces, switchWorkspace, loading, login, register, finishWorkspaceSetup, workspaceSetup, verificationPending, setVerificationPending, clearVerificationPending, logout }}>{children}</AuthContext.Provider>;
}
export const useAuth = () => React.useContext(AuthContext);

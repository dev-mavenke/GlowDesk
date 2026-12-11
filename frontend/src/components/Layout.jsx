import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { CalendarDays, UsersRound, Scissors, LayoutDashboard, Sparkles, LogOut, ExternalLink, ContactRound, BellRing, MoreHorizontal, X } from 'lucide-react';
import { useAuth } from '../auth';
import { initials } from '../api';

const links = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/appointments', label: 'Appointments', icon: CalendarDays },
  { to: '/customers', label: 'Customers', icon: UsersRound },
  { to: '/services', label: 'Services', icon: Scissors },
  { to: '/staff', label: 'Staff & hours', icon: ContactRound },
  { to: '/settings/notifications', label: 'Notifications', icon: BellRing },
];

export default function Layout() {
  const [moreOpen, setMoreOpen] = useState(false);
  const { user, workspaces, switchWorkspace, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const isStaff = user?.role === 'staff';
  const canManageNotifications = user?.role === 'owner';
  const visibleLinks = isStaff ? links.filter(link => link.to === '/appointments') : links.filter(link => link.to !== '/settings/notifications' || canManageNotifications);
  useEffect(() => { setMoreOpen(false); }, [location.pathname]);
  const moreIsActive = location.pathname.startsWith('/staff') || location.pathname.startsWith('/settings');
  const leave = () => { setMoreOpen(false); logout(); navigate('/login'); };

  return <div className="app-shell">
    <aside className="sidebar">
      <NavLink className="brand" to="/"><span className="brand-mark"><Sparkles size={18}/></span><span>glowdesk<small>STUDIO MANAGEMENT</small></span></NavLink>
      <div className="salon"><div className="salon-icon">{initials(user?.business_name || 'GlowDesk')}</div><div className="salon-copy"><b>{user?.business_name}</b><small>{user?.business_slug}</small></div></div>
      <p className="nav-label">WORKSPACE</p><nav>{visibleLinks.map(({ to, label, icon: Icon, end }) => <NavLink key={to} to={to} end={end} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}><Icon size={17}/>{label}</NavLink>)}</nav>
      <a className="public-link" href={`/book/${user?.business_slug}`} target="_blank" rel="noreferrer"><ExternalLink size={16}/> Public booking page</a>
      <div className="sidebar-bottom"><div className="avatar">{initials(user?.name)}</div><div className="user-copy"><b>{user?.name}</b><small>{user?.role || 'Salon owner'}</small></div><button className="icon-button" aria-label="Log out" title="Log out" onClick={leave}><LogOut size={16}/></button></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><div className="mobile-brand"><Sparkles size={17}/> GlowDesk</div><div className="crumb">{user?.business_name} <span>/</span> Studio</div><div className="topbar-right">
        {workspaces.length > 1 && <label className="workspace-switcher"><span className="sr-only">Salon workspace</span><select aria-label="Salon workspace" value={user?.businessId || ''} onChange={event => switchWorkspace(event.target.value)}>{workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.role}</option>)}</select></label>}
        <span className="timezone">Africa/Nairobi · KES</span><div className="avatar small-avatar" aria-label={`Signed in as ${user?.name}`}>{initials(user?.name)}</div>
      </div></header><div className="page-area"><Outlet/></div>
    </main>
    <nav className="mobile-nav" aria-label="Main navigation">
      {!isStaff && <NavLink to="/" end className={({ isActive }) => `mobile-nav-link${isActive ? ' active' : ''}`}><LayoutDashboard size={19}/><span>Home</span></NavLink>}
      <NavLink to="/appointments" className={({ isActive }) => `mobile-nav-link${isActive ? ' active' : ''}`}><CalendarDays size={19}/><span>Schedule</span></NavLink>
      {!isStaff && <NavLink to="/customers" className={({ isActive }) => `mobile-nav-link${isActive ? ' active' : ''}`}><UsersRound size={19}/><span>Clients</span></NavLink>}
      {!isStaff && <NavLink to="/services" className={({ isActive }) => `mobile-nav-link${isActive ? ' active' : ''}`}><Scissors size={19}/><span>Services</span></NavLink>}
      <button type="button" className={`mobile-nav-link${moreOpen || moreIsActive ? ' active' : ''}`} aria-expanded={moreOpen} aria-controls="mobile-more-menu" onClick={() => setMoreOpen(open => !open)}>{moreOpen ? <X size={19}/> : <MoreHorizontal size={19}/>}<span>More</span></button>
      <div className="mobile-more-menu" id="mobile-more-menu" hidden={!moreOpen}>
        {!isStaff && <NavLink to="/staff" onClick={() => setMoreOpen(false)}><ContactRound size={17}/> Staff & hours</NavLink>}
        {canManageNotifications && <NavLink to="/settings/notifications" onClick={() => setMoreOpen(false)}><BellRing size={17}/> Notifications</NavLink>}
        <a href={`/book/${user?.business_slug}`} target="_blank" rel="noreferrer" onClick={() => setMoreOpen(false)}><ExternalLink size={17}/> Public booking page</a>
        <button type="button" onClick={leave}><LogOut size={17}/> Sign out</button>
      </div>
    </nav>
  </div>;
}

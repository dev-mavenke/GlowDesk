import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth';
import Layout from './components/Layout';
import { Loading } from './components/States';
import AuthPage from './pages/AuthPage';
import { EmailVerificationPage, ForgotPasswordPage, ResetPasswordPage } from './pages/EmailAuthFlows';
import Overview from './pages/Overview';
import Appointments from './pages/Appointments';
import Customers from './pages/Customers';
import Services from './pages/Services';
import Staff from './pages/Staff';
import PublicBooking from './pages/PublicBooking';
import AcceptInvitation from './pages/AcceptInvitation';
import CustomerPortal from './pages/CustomerPortal';
import Settings from './pages/Settings';
import './style.css';

function Protected(){const {user,loading}=useAuth();const loc=useLocation();if(loading)return <Loading label="Restoring your secure session"/>;return user?<Layout/>:<Navigate to="/login" replace state={{from:loc.pathname}}/>;}
function AppRoutes(){const {user,verificationPending}=useAuth();const staffOnly=user?.role==='staff';const canManageNotifications=user?.role==='owner';return <Routes>
  <Route path="/login" element={user?<Navigate to="/" replace/>:verificationPending?<EmailVerificationPage/>:<AuthPage/>}/>
  <Route path="/register" element={user?<Navigate to="/" replace/>:<AuthPage mode="register"/>}/>
  <Route path="/verify-email" element={<EmailVerificationPage/>}/>
  <Route path="/forgot-password" element={<ForgotPasswordPage/>}/>
  <Route path="/reset-password" element={<ResetPasswordPage/>}/>
  <Route path="/book/:slug" element={<PublicBooking/>}/>
  <Route path="/accept-invite" element={<AcceptInvitation/>}/>
  <Route path="/customer" element={<CustomerPortal/>}/>
  <Route element={<Protected/>}><Route path="/" element={staffOnly?<Navigate to="/appointments" replace/>:<Overview/>}/><Route path="/appointments" element={<Appointments/>}/><Route path="/customers" element={staffOnly?<Navigate to="/appointments" replace/>:<Customers/>}/><Route path="/services" element={staffOnly?<Navigate to="/appointments" replace/>:<Services/>}/><Route path="/staff" element={staffOnly?<Navigate to="/appointments" replace/>:<Staff/>}/><Route path="/settings/notifications" element={canManageNotifications?<Settings/>:<Navigate to={staffOnly?'/appointments':'/'} replace/>}/></Route>
  <Route path="*" element={<Navigate to={user?'/':'/login'} replace/>}/>
</Routes>;}
createRoot(document.getElementById('root')).render(<React.StrictMode><BrowserRouter><AuthProvider><AppRoutes/></AuthProvider></BrowserRouter></React.StrictMode>);

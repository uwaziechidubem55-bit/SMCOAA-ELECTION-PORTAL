// SMCOAA Presence — the heartbeat that tells the Super Admin Dashboard who is
// on which page, right now. Renders NOTHING. Mounted exactly ONCE in App.jsx,
// so it automatically covers every page of the app.
// How it works: every page change + every 45 seconds it quietly tells the
// server "I'm still here, on this page". The server counts anyone seen in the
// last 2 minutes as ONLINE. If the pings ever fail, the site is unaffected.
import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';

function detectRole() {
  try {
    if (localStorage.getItem('smcoaa_adminToken')) return 'admin';
    if (localStorage.getItem('smcoaa_staffToken')) return 'staff';
    if (localStorage.getItem('smcoaa_voterSession')) return 'voter';
  } catch (e) { /* private browsing — treat as visitor */ }
  return 'visitor';
}

function getAnonId() {
  try {
    let id = localStorage.getItem('smcoaa_presence_id');
    if (!id) {
      id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      localStorage.setItem('smcoaa_presence_id', id);
    }
    return id;
  } catch (e) {
    return 'p_temp_' + Math.random().toString(36).slice(2, 10);
  }
}

// A logged-in student sends a signed session; the server resolves its S/N
// so the Super Admin's online list can show the person instead of a random code.
function voterIdentity() {
  try {
    const session = JSON.parse(localStorage.getItem('smcoaa_voterSession') || 'null');
    return session?.sn ? String(session.sn) : '';
  } catch (e) {
    return '';
  }
}

function voterToken() {
  try {
    const session = JSON.parse(localStorage.getItem('smcoaa_voterSession') || 'null');
    return session?.accessToken || '';
  } catch (e) { return ''; }
}

async function ping(page, anonId) {
  try {
    const role = detectRole();
    await fetch('/api/student?action=presence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(role === 'voter' && voterToken() ? { 'Authorization': `Bearer ${voterToken()}` } : {}) },
      body: JSON.stringify({ anonId, page, role, memberId: role === 'voter' ? voterIdentity() : '' }),
    });
  } catch (e) { /* offline — ignore. Monitoring must NEVER break the site */ }
}

export function PresenceProvider() {
  const location = useLocation();
  const anonRef = useRef(null);
  if (!anonRef.current) anonRef.current = getAnonId();

  useEffect(() => {
    const page = location.pathname || '/';
    ping(page, anonRef.current);
    const timer = setInterval(() => ping(page, anonRef.current), 45000);
    return () => clearInterval(timer);
  }, [location]);

  return null;
}

export default PresenceProvider;

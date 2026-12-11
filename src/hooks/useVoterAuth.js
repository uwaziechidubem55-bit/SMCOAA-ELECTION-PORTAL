import { useState } from 'react';

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const error = new Error(data.message || 'Unable to sign in.');
    error.status = res.status;
    error.code = data.code;
    throw error;
  }
  return data;
}

export default function useVoterAuth() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const login = async (phoneNumber) => {
    setLoading(true);
    setError('');
    try {
      const data = await post('/api/student-login', { phoneNumber });
      const member = data.member;
      if (!member || !member.name || !member.accessToken) {
        throw new Error('The voter record could not be verified. Please contact the Election Officer.');
      }
      const session = {
        name: member.name,
        ...(member.sn !== undefined ? { sn: member.sn } : {}),
        hasVoted: Boolean(member.hasVoted),
        accessToken: member.accessToken,
      };
      localStorage.setItem('smcoaa_voterSession', JSON.stringify(session));
      return { success: true, member: session };
    } catch (err) {
      const message = err.status === 429
        ? err.message
        : err.message || 'Unable to sign in. Please try again.';
      setError(message);
      return { success: false, error: message };
    } finally {
      setLoading(false);
    }
  };

  return { loading, error, login, setError };
}

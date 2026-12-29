import { useEffect, useState } from 'react';
import { UserRound } from 'lucide-react';
import type { CurrentUser } from '../../contracts/current-user';
import { api, ApiError } from '../api';

type ProfileState = { kind: 'loading' | 'unavailable' | 'signed-out' } | { kind: 'ready'; user: CurrentUser };

export function CurrentUserBadge() {
  const [profile, setProfile] = useState<ProfileState>({ kind: 'loading' });
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api.getCurrentUser(controller.signal).then(user => {
      if (!controller.signal.aborted) setProfile({ kind: 'ready', user });
    }).catch(error => {
      if (controller.signal.aborted) return;
      const signedOut = error instanceof ApiError && error.status === 401;
      setProfile({ kind: signedOut ? 'signed-out' : 'unavailable' });
    });
    return () => controller.abort();
  }, []);

  const label = profile.kind === 'ready' ? profile.user.displayName : profile.kind === 'loading' ? '正在读取用户'
    : profile.kind === 'signed-out' ? '请重新登录' : '用户资料不可用';
  const avatar = profile.kind === 'ready' && !avatarFailed ? profile.user.avatarUrl : null;
  return <div className="current-user" role="status" aria-label="当前用户">
    <span className="current-user-avatar" aria-hidden="true">
      {avatar ? <img src={avatar} alt="" referrerPolicy="no-referrer" onError={() => setAvatarFailed(true)} />
        : <UserRound size={16} />}
    </span>
    <span className="current-user-name" title={label}>{label}</span>
  </div>;
}

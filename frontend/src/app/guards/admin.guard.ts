import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService } from '../services/auth.service';

export const adminGuard: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.initialization;
  if (!auth.isLoggedIn()) return router.parseUrl('/login');
  if (auth.isAdmin()) return true;
  return router.parseUrl('/access-denied');
};

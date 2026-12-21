import { routes } from '../../app.routes';
import { authGuard } from '../../guards/auth.guard';

describe('storage-test route', () => {
  it('is nested in public routes and protected only by authGuard', () => {
    const publicRoute = routes.find((route) => route.path === '');
    const storageTestRoute = publicRoute?.children?.find(
      (route) => route.path === 'storage-test',
    );

    expect(storageTestRoute).toBeDefined();
    expect(storageTestRoute?.canActivate).toEqual([authGuard]);
  });
});

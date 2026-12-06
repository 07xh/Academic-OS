import { test, expect } from '@playwright/test';

const EMAIL = 'auth-center-e2e@example.test';
const PASSWORD = 'synthetic-only-password-2026';

test('email registration, password sign-in and workspace session handoff', async ({ page }) => {
  const calls = [];
  let signedIn = false;
  await page.route('**/api/auth/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON?.() || null;
    calls.push({ path, method: request.method(), body });
    if (path.endsWith('/get-session')) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(signedIn ? {
          user: { id: 'auth-e2e-user', email: EMAIL },
          session: { id: 'auth-e2e-session' }
        } : {})
      });
    }
    if (path.endsWith('/sign-up/email')) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ user: { id: 'auth-e2e-user', email: EMAIL } })
      });
    }
    if (path.endsWith('/sign-in/email')) {
      signedIn = true;
      return route.fulfill({
        status: 200, contentType: 'application/json',
        headers: { 'set-cookie': '__Secure-xiaoxu_auth_session=synthetic-session; Path=/; HttpOnly; Secure; SameSite=Lax' },
        body: JSON.stringify({ token: 'synthetic-session' })
      });
    }
    if (path.endsWith('/sign-out')) {
      signedIn = false;
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await page.route('**/api/v1/auth/me', async route => {
    return route.fulfill({
      status: signedIn ? 200 : 401,
      contentType: 'application/json',
      body: JSON.stringify(signedIn
        ? { authenticated: true, provider: 'better_auth', ownerId: 'auth-e2e-user' }
        : { authenticated: false })
    });
  });

  await page.goto('/account/');
  await page.locator('#toSignup').click();
  await page.locator('#name').fill('Auth Center E2E');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#confirmPassword').fill(PASSWORD);
  await page.locator('#accountForm button[type=submit]').click();
  await expect(page.locator('#message')).toContainText('验证邮件');
  const registration = calls.find(call => call.path.endsWith('/sign-up/email'));
  expect(registration?.body).toMatchObject({
    name: 'Auth Center E2E', email: EMAIL, password: PASSWORD
  });
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(PASSWORD);

  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#accountForm button[type=submit]').click();
  await expect(page).toHaveURL(url => new URL(url).pathname === '/');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('xiaoxu_owner_login_seen'))).toBe('1');
  await page.evaluate(() => window.setPage('profile'));
  await expect(page.locator('[data-owner-auth-entry-title]')).toHaveText('云端已连接');

  await page.locator('[data-owner-auth-open]').click();
  await expect(page).toHaveURL(url => new URL(url).pathname === '/account/');
  await expect(page.locator('#signedIn')).toBeVisible();
  await expect(page.locator('#signedInEmail')).toHaveText(EMAIL);
  expect(calls.map(call => call.path)).toContain('/api/auth/sign-in/email');
});

test('unverified sign-in shows a generic message and never stores the password', async ({ page }) => {
  await page.route('**/api/auth/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/get-session')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    if (path.endsWith('/sign-in/email')) {
      return route.fulfill({
        status: 403, contentType: 'application/json',
        body: JSON.stringify({ code: 'EMAIL_NOT_VERIFIED' })
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/account/');
  await page.locator('#email').fill(EMAIL);
  await page.locator('#password').fill(PASSWORD);
  await page.locator('#accountForm button[type=submit]').click();
  await expect(page.locator('#message')).toContainText('无法登录');
  await expect(page.locator('#message')).not.toContainText('邮箱不存在');
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(PASSWORD);
});

test('password reset removes the token from the URL and submits only the new password', async ({ page }) => {
  const calls = [];
  await page.route('**/api/auth/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/reset-password')) {
      calls.push(route.request().postDataJSON());
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: true }) });
    }
    if (path.endsWith('/get-session')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/reset-password/?token=synthetic-one-time-token');
  await expect(page).toHaveURL(url => new URL(url).pathname === '/reset-password/');
  await expect.poll(() => page.evaluate(() => location.search)).toBe('');
  await page.locator('#password').fill('synthetic-new-password-2026');
  await page.locator('#confirmPassword').fill('synthetic-new-password-2026');
  await page.locator('#resetForm button[type=submit]').click();
  await expect(page.locator('#message')).toContainText('密码已重置');
  expect(calls).toEqual([{
    token: 'synthetic-one-time-token',
    newPassword: 'synthetic-new-password-2026'
  }]);
  await expect(page).toHaveURL(url => new URL(url).pathname === '/account/' && new URL(url).searchParams.get('reset') === 'success');
});

test('existing email session is displayed and sign-out clears the workspace hint', async ({ page }) => {
  let signedIn = true;
  await page.route('**/api/auth/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/get-session')) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(signedIn ? {
          user: { id: 'auth-e2e-user', email: EMAIL },
          session: { id: 'auth-e2e-session' }
        } : {})
      });
    }
    if (path.endsWith('/sign-out')) {
      signedIn = false;
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/account/');
  await expect(page.locator('#signedIn')).toBeVisible();
  await expect(page.locator('#signedInEmail')).toHaveText(EMAIL);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('xiaoxu_owner_login_seen'))).toBe('1');
  await page.locator('#signOut').click();
  await expect(page.locator('#signedIn')).toBeHidden();
  await expect(page.locator('#accountForm')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('xiaoxu_owner_login_seen'))).toBeNull();
});


test('verification resend uses the dedicated endpoint and handles rate limiting', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/auth/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/send-verification-email')) {
      requests++;
      expect(route.request().postDataJSON().email).toBe('auth-center-e2e@example.test');
      return route.fulfill({ status: requests === 1 ? 200 : 429, contentType: 'application/json', body: '{}' });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/account/');
  await page.locator('#email').fill('auth-center-e2e@example.test');
  await page.locator('#resendVerification').click();
  await expect(page.locator('#message')).toContainText('如果该邮箱需要验证');
  await page.locator('#resendVerification').click();
  await expect(page.locator('#message')).toContainText('请求过于频繁');
  expect(requests).toBe(2);
});

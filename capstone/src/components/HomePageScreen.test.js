import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import HomePageScreen from './HomePageScreen';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('../assets/images/STS_Logo.png', () => 'logo.png');
jest.mock('../assets/images/BG.jpg', () => 'school.jpg');

describe('Public homepage additional sections', () => {
  let container;
  let root;
  const originalAndroid = process.env.REACT_APP_ANDROID_DOWNLOAD_URL;
  const originalIos = process.env.REACT_APP_IOS_INSTALL_URL;

  beforeEach(() => {
    global.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockNavigate.mockReset();
    localStorage.clear();
    delete process.env.REACT_APP_ANDROID_DOWNLOAD_URL;
    delete process.env.REACT_APP_IOS_INSTALL_URL;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    if (originalAndroid === undefined) delete process.env.REACT_APP_ANDROID_DOWNLOAD_URL;
    else process.env.REACT_APP_ANDROID_DOWNLOAD_URL = originalAndroid;
    if (originalIos === undefined) delete process.env.REACT_APP_IOS_INSTALL_URL;
    else process.env.REACT_APP_IOS_INSTALL_URL = originalIos;
  });

  test('preserves original hero and login, then appends public content and footer', () => {
    act(() => root.render(<HomePageScreen />));
    const hero = container.firstElementChild;
    expect(hero.className).toBe('home-container');
    expect(hero.querySelector('.school-name-title').textContent).toBe('SAINT THERESE SCHOOL');
    expect(hero.querySelector('.welcome-subtext').textContent).toBe('Welcome to the Gamified Portal');
    expect(hero.querySelector('.instruction-text').textContent).toBe('Please Login to continue');
    const login = hero.querySelector('.sts-main-btn');
    expect(login.textContent.trim()).toBe('LOGIN');
    act(() => login.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(mockNavigate).toHaveBeenCalledWith('/login');
    const content = hero.nextElementSibling;
    expect(content.tagName).toBe('MAIN');
    expect(Array.from(content.querySelectorAll('h2')).map((h) => h.textContent)).toEqual([
      'About Saint Therese School',
      "About Theresian's Quest",
      "Download Theresian's Quest",
    ]);
    expect(content.nextElementSibling.tagName).toBe('FOOTER');
    const footer = content.nextElementSibling;
    expect(footer.tagName).toBe('FOOTER');
    expect(Array.from(footer.querySelectorAll('.sts-public-contact > div'), (item) => [
      item.querySelector('dt').textContent,
      item.querySelector('dd').textContent,
    ])).toEqual([
      ['Address', '27 Aurora Drive, Vergonville Subd. Pulang Lupa, Las Pinas, Philippines, 1742'],
      ['Contact number', '288745327'],
      ['Email', 'stslp94@gmail.com'],
    ]);
    const emailLink = footer.querySelector('.sts-public-contact a[href="mailto:stslp94@gmail.com"]');
    expect(emailLink.textContent).toBe('stslp94@gmail.com');
    expect(footer.textContent).not.toContain('To be provided');
  });

  test('does not offer download actions before approved URLs are set', () => {
    act(() => root.render(<HomePageScreen />));
    const downloads = container.querySelector('#game-downloads');
    expect(downloads.querySelectorAll('button:disabled')).toHaveLength(2);
    expect(downloads.querySelectorAll('a')).toHaveLength(0);
    expect(downloads.textContent).toContain('registered iPhone');
  });

  test('enables configured HTTPS links without changing login', () => {
    process.env.REACT_APP_ANDROID_DOWNLOAD_URL = 'https://example.com/game.apk';
    process.env.REACT_APP_IOS_INSTALL_URL = 'https://example.com/install';
    act(() => root.render(<HomePageScreen />));
    const links = Array.from(container.querySelectorAll('#game-downloads a'));
    expect(links.map((link) => link.href)).toEqual([
      'https://example.com/game.apk', 'https://example.com/install',
    ]);
    expect(container.querySelector('.sts-main-btn').textContent.trim()).toBe('LOGIN');
  });

  test('rejects insecure and credential-bearing download URLs', () => {
    process.env.REACT_APP_ANDROID_DOWNLOAD_URL = 'http://example.com/game.apk';
    process.env.REACT_APP_IOS_INSTALL_URL = 'https://user:secret@example.com/install';
    act(() => root.render(<HomePageScreen />));
    expect(container.querySelectorAll('#game-downloads button:disabled')).toHaveLength(2);
  });
});

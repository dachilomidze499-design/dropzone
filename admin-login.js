(() => {
  const api = window.DropZoneAdminApi;
  const form = document.getElementById('admin-login-form');
  const message = document.getElementById('admin-login-message');
  const supportedLanguages = ['ka', 'en', 'ru'];

  // 4-ნიშნა PIN-ზე ავტომატური გაგზავნა. თუ PIN-ის სიგრძე შეიცვლება, ჩააყენე 0 (გამორთვა).
  const AUTO_SUBMIT_LENGTH = 4;

  // ძველი კლიენტური დაცვის დარჩენილი ნიშანი ამოვშალოთ, რომ სერვერულ სესიას არ შეეწინააღმდეგოს.
  try { sessionStorage.removeItem('dz_admin_auth'); } catch (error) { /* საცავი მიუწვდომელია */ }

  const copy = {
    ka: {
      eyebrow: 'ADMIN / უსაფრთხო წვდომა',
      title: 'ადმინისტრატორის შესვლა',
      description: 'შეიყვანე ადმინისტრატორის PIN პანელში შესასვლელად.',
      pinLabel: 'PIN კოდი',
      submit: 'შესვლა',
      kicker: ['DROPZONE / MANAGEMENT', 'ADMIN / PIN'],
      checking: 'PIN მოწმდება…',
      required: 'შეიყვანე ადმინისტრატორის PIN.',
      invalidPin: 'PIN არასწორია. სცადე ხელახლა.',
      rateLimited: 'PIN-ის მცდელობების ლიმიტი ამოიწურა. სცადე 15 წუთის შემდეგ.',
      unavailable: 'ადმინისტრატორის შესვლა ამჟამად მიუწვდომელია. სცადე მოგვიანებით.',
      expired: 'PIN სესია დასრულდა. გასაგრძელებლად შეიყვანე PIN ხელახლა.',
      localMode: 'სერვერზე /api/admin ან ADMIN_PIN კონფიგურირებული არ არის: პანელი იხსნება ლოკალურ რეჟიმში (მხოლოდ ამ ბრაუზერის მონაცემები). Vercel-ში დააყენე ADMIN_PIN და ADMIN_SESSION_SECRET.',
      configurationMissing: 'ადმინისტრატორის სერვერული კონფიგურაცია აკლია. Vercel-ში დააყენე ADMIN_PIN, ADMIN_SESSION_SECRET, FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY და FIREBASE_STORAGE_BUCKET.'
    },
    en: {
      eyebrow: 'ADMIN / SECURE ACCESS',
      title: 'Administrator sign in',
      description: 'Enter the administrator PIN to access the dashboard.',
      pinLabel: 'PIN code',
      submit: 'Sign in',
      kicker: ['DROPZONE / MANAGEMENT', 'ADMIN / PIN'],
      checking: 'Verifying PIN…',
      required: 'Enter the administrator PIN.',
      invalidPin: 'Incorrect PIN. Please try again.',
      rateLimited: 'Too many PIN attempts. Try again in 15 minutes.',
      unavailable: 'Administrator sign in is currently unavailable. Try again later.',
      expired: 'Your PIN session has expired. Enter the PIN again to continue.',
      localMode: 'The server /api/admin or ADMIN_PIN is not configured: the dashboard opens in local mode (this browser only). Set ADMIN_PIN and ADMIN_SESSION_SECRET in Vercel.',
      configurationMissing: 'The administrator server configuration is incomplete. Set ADMIN_PIN, ADMIN_SESSION_SECRET, FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY, and FIREBASE_STORAGE_BUCKET in Vercel.'
    },
    ru: {
      eyebrow: 'АДМИН / БЕЗОПАСНЫЙ ДОСТУП',
      title: 'Вход администратора',
      description: 'Введите PIN-код администратора для доступа к панели.',
      pinLabel: 'PIN-код',
      submit: 'Войти',
      kicker: ['DROPZONE / УПРАВЛЕНИЕ', 'АДМИН / PIN'],
      checking: 'Проверка PIN-кода…',
      required: 'Введите PIN-код администратора.',
      invalidPin: 'Неверный PIN-код. Попробуйте ещё раз.',
      rateLimited: 'Превышено число попыток. Попробуйте снова через 15 минут.',
      unavailable: 'Вход администратора временно недоступен. Попробуйте позже.',
      expired: 'Срок действия PIN-сессии истёк. Введите PIN-код ещё раз.',
      localMode: 'Сервер /api/admin или ADMIN_PIN не настроен: панель открывается в локальном режиме (только этот браузер). Задайте ADMIN_PIN и ADMIN_SESSION_SECRET в Vercel.',
      configurationMissing: 'Конфигурация сервера администратора неполная. Задайте в Vercel ADMIN_PIN, ADMIN_SESSION_SECRET, FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY и FIREBASE_STORAGE_BUCKET.'
    }
  };
  let language = 'ka';
  let busy = false;
  let serverConfigurationMissing = false;

  function applyLanguage() {
    const text = copy[language];
    document.documentElement.lang = language;
    document.title = `${text.title} | DropZone Market`;
    document.querySelectorAll('[data-login-copy]').forEach(element => {
      element.textContent = text[element.dataset.loginCopy];
    });
    document.querySelectorAll('.admin-pin-page .page-kicker span').forEach((element, index) => {
      element.textContent = text.kicker[index] || element.textContent;
    });
    document.querySelectorAll('[data-language]').forEach(button => {
      const selected = button.dataset.language === language;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    if (new URLSearchParams(location.search).has('expired')) message.textContent = text.expired;
    else if (serverConfigurationMissing) message.textContent = text.configurationMissing;
  }

  function showConfigurationError(error) {
    if (![
      'admin_pin_not_configured',
      'admin_session_secret_invalid',
      'firebase_admin_not_configured',
      'firebase_admin_configuration_invalid'
    ].includes(error?.code)) return false;
    serverConfigurationMissing = true;
    message.textContent = copy[language].configurationMissing;
    return true;
  }

  try {
    const savedLanguage = JSON.parse(localStorage.getItem('dz-language') || '"ka"');
    language = supportedLanguages.includes(savedLanguage) ? savedLanguage : 'ka';
  } catch (error) {
    console.error('Unable to read the saved language preference.', error);
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-language]');
    if (!button || !supportedLanguages.includes(button.dataset.language)) return;
    language = button.dataset.language;
    applyLanguage();
  });
  applyLanguage();

  async function submitPin() {
    if (busy) return;
    const button = form.querySelector('button[type="submit"]');
    const pin = String(new FormData(form).get('pin') || '');
    if (!pin) {
      message.textContent = copy[language].required;
      return;
    }
    if (!api) {
      message.textContent = copy[language].unavailable;
      return;
    }

    busy = true;
    button.disabled = true;
    message.textContent = copy[language].checking;
    try {
      const result = await api.login(pin);
      form.reset();
      if (result?.mode === 'local') {
        message.textContent = copy[language].localMode;
        window.setTimeout(() => location.replace('admin.html'), 2500);
        return;
      }
      location.replace('admin.html');
    } catch (error) {
      console.error('Admin PIN verification failed.', error.code || 'admin_api_failed');
      message.textContent = showConfigurationError(error) ? copy[language].configurationMissing
        : error.code === 'invalid_pin' ? copy[language].invalidPin
        : error.code === 'pin_rate_limited' ? copy[language].rateLimited
          : copy[language].unavailable;
      form.elements.pin.focus();
      form.elements.pin.select();
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    submitPin();
  });

  // ავტომატური გაგზავნა: busy დროშა იცავს ორმაგი გაშვებისგან (Enter + ავტო-გაგზავნა).
  form.elements.pin.addEventListener('input', event => {
    const value = event.target.value;
    if (AUTO_SUBMIT_LENGTH > 0 && value.length === AUTO_SUBMIT_LENGTH && /^\d+$/.test(value) && !busy) {
      submitPin();
    }
  });

  if (api) {
    api.getSession().then(result => {
      if (result.authenticated) location.replace('admin.html');
      else if (result.localFallback) {
        serverConfigurationMissing = true;
        message.textContent = copy[language].configurationMissing;
      }
    }).catch(error => {
      console.error('Unable to check the administrator session.', error);
      if (!showConfigurationError(error)) message.textContent = error.message || copy[language].unavailable;
    });
  } else {
    message.textContent = copy[language].unavailable;
  }
})();

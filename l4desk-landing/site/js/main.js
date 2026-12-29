(() => {
  // Yandex Metrika loads from this first-party script on the public landing page only.
  const counter = 115248881;
  const production = location.hostname === 'l4desk.ru';
  function goal(name) {
    if (!production) return;
    try { window.ym?.(counter, 'reachGoal', name); } catch { /* Analytics must not interrupt the form. */ }
  }
  if (production) {
    const ym = window.ym = window.ym || function () { (ym.a = ym.a || []).push(arguments); };
    ym.l = ym.l || Date.now();
    const src = 'https://mc.yandex.ru/metrika/tag.js?id=' + counter;
    if (!Array.from(document.scripts).some(script => script.src === src)) {
      const tag = document.createElement('script');
      tag.async = true;
      tag.src = src;
      document.head.append(tag);
    }
    ym(counter, 'init', {
      ssr: true, webvisor: true, clickmap: true, ecommerce: 'dataLayer',
      referrer: document.referrer, url: location.href, accurateTrackBounce: true, trackLinks: true
    });
  }

  document.querySelectorAll('a[href="https://dev.leo4.ru:3000/register"]').forEach(link => {
    link.addEventListener('click', () => goal('register_click'));
  });

  const yearEl = document.getElementById("year");
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  // Mobile nav
  const toggle = document.querySelector(".nav-toggle");
  const nav = document.querySelector(".nav");
  if (toggle && nav) {
    toggle.addEventListener("click", () => {
      const open = nav.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", open ? "Закрыть меню" : "Открыть меню");
    });
    nav.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => {
        nav.classList.remove("is-open");
        toggle.setAttribute("aria-expanded", "false");
        toggle.setAttribute("aria-label", "Открыть меню");
      });
    });
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && nav?.classList.contains("is-open")) {
      nav.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "Открыть меню");
      toggle.focus();
    }
  });

  // Select the topic for the contact form.
  const previewOptions = Array.from(document.querySelectorAll("[data-preview-topic]"));
  previewOptions.forEach((option) => {
    option.addEventListener("click", () => {
      previewOptions.forEach((item) => {
        const active = item === option;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-pressed", String(active));
      });
    });
  });

  const inquiries = {
    custom: 'Хотим разработать ИИ-ассистента под наше ПО и регламенты поддержки.',
    '1c': 'Интересует расширение ИИ-ассистента для диагностики обмена данными в 1С.',
    print: 'Хотим автоматизировать диагностику печати на ПК клиентов.',
    it: 'Хотим проверять версии и ошибки запуска приложения после обновлений.',
    vendor: 'Интересует расширение для диагностики обмена данными нашего приложения.',
    cameras: 'Хотим обсудить подключение IP-камер и сбор снимков по событиям.',
    enterprise: 'Интересует установка L4Desk на корпоративном сервере.',
  };
  const inquiryTopics = { cameras: 'IP-камеры', enterprise: 'Сервер компании' };
  const form = document.getElementById("contact-form");
  const previewButton = document.getElementById("preview-interest");
  const status = document.getElementById("form-status");
  if (form && previewButton && status) {
    let requestId = crypto.randomUUID();
    let submitted = false;
    let loadingCaptcha = false;
    let captchaProvider = null;
    let nativeChallenge = null;
    let nativeAnswer = null;
    const captchaContainer = document.getElementById("captcha-container");
    const loadCaptcha = async () => {
      if (loadingCaptcha) return;
      loadingCaptcha = true;
      try {
        const response = await fetch("/api/captcha/challenge", { cache: "no-store", signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error("CAPTCHA unavailable");
        const config = await response.json();
        if (!["native", "smartcaptcha", "off"].includes(config.provider)) throw new Error("Invalid provider");
        captchaProvider = config.provider;
        if (captchaProvider === "off") { captchaContainer.hidden = true; return; }
        if (captchaProvider === "native") {
          if (!config.challenge) throw new Error("Missing challenge");
          nativeChallenge = config.challenge;
          captchaContainer.classList.remove("smart-captcha");
          captchaContainer.style.height = "auto";
          captchaContainer.replaceChildren();
          const label = document.createElement("label");
          label.textContent = `Сколько будет ${nativeChallenge.question}?`;
          nativeAnswer = document.createElement("input");
          nativeAnswer.className = "ym-disable-keys";
          nativeAnswer.type = "text"; nativeAnswer.inputMode = "numeric";
          nativeAnswer.maxLength = 3; nativeAnswer.autocomplete = "off";
          label.append(nativeAnswer);
          const retry = document.createElement("button");
          retry.type = "button"; retry.textContent = "Другой пример";
          retry.onclick = () => { loadingCaptcha = false; void loadCaptcha(); };
          captchaContainer.append(label, retry);
          return;
        }
      const script = document.createElement("script");
      script.src = "https://smartcaptcha.yandexcloud.net/captcha.js";
      script.defer = true;
      script.onerror = () => {
        status.textContent = "CAPTCHA не загрузилась. Обновите страницу или напишите нам по email.";
      };
      document.head.append(script);
      } catch {
        captchaProvider = null;
        loadingCaptcha = false;
        status.textContent = "CAPTCHA не загрузилась. Повторите проверку или напишите нам по email.";
        captchaContainer.replaceChildren();
        const retry = document.createElement("button");
        retry.type = "button"; retry.textContent = "Повторить CAPTCHA";
        retry.onclick = () => { void loadCaptcha(); };
        captchaContainer.append(retry);
      }
    };
    if ("IntersectionObserver" in window) {
      const captchaObserver = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadCaptcha();
          captchaObserver.disconnect();
        }
      }, { rootMargin: "400px" });
      captchaObserver.observe(form);
    } else {
      loadCaptcha();
    }
    form.addEventListener("focusin", loadCaptcha, { once: true });
    form.addEventListener("input", () => {
      if (!submitted) requestId = crypto.randomUUID();
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submitted || previewButton.disabled || !form.reportValidity()) return;
      const values = new FormData(form);
      const answer = nativeAnswer?.value || "";
      const token = captchaProvider === "off" ? "off" : captchaProvider === "native"
        ? (nativeChallenge && nativeChallenge.expires_at * 1000 > Date.now() && /^[0-9]{1,3}$/.test(answer) ? `${nativeChallenge.token}.${answer}` : null)
        : captchaProvider === "smartcaptcha" ? (window.smartCaptcha?.getResponse() || values.get("smart-token")) : null;
      if (!token) {
        loadCaptcha();
        status.textContent = "Пройдите проверку CAPTCHA перед отправкой.";
        return;
      }
      previewButton.disabled = true;
      form.setAttribute("aria-busy", "true");
      status.textContent = "Отправляем обращение…";
      try {
        const response = await fetch(form.action, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: values.get("name"), email: values.get("email"), message: values.get("message"),
            topic: document.querySelector("[data-preview-topic].is-active")?.dataset.previewTopic,
            consent: values.get("consent") === "on", "smart-token": token, request_id: requestId,
          }),
          signal: AbortSignal.timeout(45000),
        });
        const result = await response.json();
        status.textContent = result.message || "Не удалось отправить обращение. Попробуйте позже.";
        if (response.ok && result.ok) {
          submitted = true;
          goal('lead_sent');
          previewButton.textContent = "Обращение отправлено";
          form.querySelectorAll("input, textarea, [data-preview-topic]").forEach((field) => { field.disabled = true; });
        }
      } catch {
        status.textContent = "Не удалось получить подтверждение отправки. Проверьте почту перед повтором: обращение могло быть принято.";
      } finally {
        form.removeAttribute("aria-busy");
        if (!submitted) {
          previewButton.disabled = false;
          if (captchaProvider === "native") { loadingCaptcha = false; void loadCaptcha(); }
          else window.smartCaptcha?.reset();
        }
      }
    });
  }

  const names = {
    desk: 'Рабочий стол', console: 'Консоль', files: 'Файловый менеджер',
    mcp: 'Внешний ИИ через L4MCP', assistant: 'Встроенный ИИ-ассистент', cameras: 'Видеостена камер', screens: 'Видеостена экранов',
  };
  const walls = {
    cameras: ['Рампа 02', 'Склад А', 'Упаковка', 'Въезд'],
    screens: ['Диспетчерская', 'Зона приёмки', 'Комплектация', 'Отгрузка'],
  };
  const mediaVersion = new URL(document.currentScript.src).search;
  const src = name => 'images/studio/' + name + '.webp' + mediaVersion;
  const viewer = document.querySelector('#viewer');
  const media = document.querySelector('#media');
  const preview = document.querySelector('.preview button[data-zoom]');
  const panels = [...document.querySelectorAll('[data-panel]')];
  const tiles = document.querySelector('.tiles');
  const hero = document.querySelector('.hero-screen');
  const scenes = document.querySelectorAll('[data-scene]');

  function setPreview(button, name) {
    button.dataset.zoom = name;
    button.setAttribute('aria-label', 'Увеличить пример «' + names[name] + '»');
    const image = button.querySelector('img');
    image.srcset = src(name + '-sm') + ' 800w, ' + src(name) + ' 1600w';
    image.src = src(name);
    image.alt = names[name] + ' · демонстрационный пример';
  }
  const sceneNotes = {
    desk: 'Пример сеанса · экран диспетчера',
    console: 'Пример сеанса · проверка службы печати',
    assistant: 'Чат в портале · демонстрационные данные',
  };
  scenes.forEach(scene => scene.onclick = () => {
    scenes.forEach(item => item.setAttribute('aria-pressed', String(scene === item)));
    setPreview(hero, scene.dataset.scene);
    document.querySelector('.scene-note').textContent = sceneNotes[scene.dataset.scene];
  });
  function selectFeature(name) {
    for (const article of panels) {
      const current = name === article.dataset.panel;
      article.classList.toggle('selected', current);
      article.querySelector('button').setAttribute('aria-expanded', String(current));
      article.querySelector('div').hidden = !current;
    }
    setPreview(preview, name);
  }
  panels.forEach(article => article.querySelector('button').onclick = () => selectFeature(article.dataset.panel));
  document.querySelectorAll('[data-choose]').forEach(a => a.onclick = () => selectFeature(a.dataset.choose));
  function selectWall(name) {
    document.querySelectorAll('button[data-wall]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.wall === name)));
    tiles.dataset.group = name;
    tiles.setAttribute('aria-label', names[name]);
    tiles.querySelectorAll('button').forEach((b, i) => {
      b.querySelector('b').textContent = walls[name][i];
      const image = b.querySelector('img');
      image.srcset = src(name + '-sm') + ' 800w, ' + src(name) + ' 1600w';
      image.src = src(name + '-sm');
    });
    document.querySelector('.all').dataset.zoom = name;
  }
  document.querySelectorAll('[data-wall]').forEach(b => b.onclick = () => selectWall(b.dataset.wall));
  const selectHash = () => {
    const panel = panels.find(p => '#' + p.id === location.hash);
    if (panel) selectFeature(panel.dataset.panel);
  };
  selectWall(document.querySelector('button[data-wall][aria-pressed="true"]').dataset.wall);
  selectFeature('console');
  selectHash();
  window.addEventListener('hashchange', selectHash);

  function show(title, element) {
    document.getElementById('viewer-title').textContent = title;
    media.replaceChildren(element);
    viewer.showModal();
  }
  document.querySelectorAll('[data-zoom]').forEach(b => b.onclick = () => {
    const image = new Image();
    image.src = src(b.dataset.zoom);
    image.alt = names[b.dataset.zoom];
    show(image.alt + ' · пример', image);
  });
  tiles.querySelectorAll('button').forEach((b, i) => b.onclick = () => {
    const shot = b.querySelector('.crop').cloneNode(true);
    shot.querySelector('img').removeAttribute('srcset');
    shot.querySelector('img').src = src(tiles.dataset.group);
    shot.querySelector('img').loading = 'eager';
    show(walls[tiles.dataset.group][i] + ' · пример', shot);
  });
  document.querySelectorAll('[data-film]').forEach(b => b.onclick = () => {
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.poster = 'images/studio/support-tour.jpg' + mediaVersion;
    video.src = 'images/studio/support-tour.mp4' + mediaVersion;
    const track = document.createElement('track');
    track.kind = 'captions';
    track.srclang = 'ru';
    track.label = 'Русский';
    track.src = 'images/studio/support-tour.vtt' + mediaVersion;
    video.append(track);
    show('L4Desk · обзор сервиса', video);
    video.play().catch(() => { /* The native play control remains available. */ });
    goal('overview_play');
  });
  viewer.querySelector('button').onclick = () => viewer.close();
  viewer.addEventListener('click', event => {
    if (event.target === viewer) viewer.close();
  });
  viewer.addEventListener('close', () => {
    media.querySelector('video')?.pause();
    media.replaceChildren();
  });
  const cases = document.querySelectorAll('[data-case]');
  cases.forEach(button => button.addEventListener('click', () => {
    cases.forEach(item => {
      item.setAttribute('aria-pressed', String(item === button));
      document.getElementById(item.getAttribute('aria-controls')).hidden = item !== button;
    });
  }));

  const message = form.elements.namedItem('message');
  let suggestion = '';
  previewOptions.forEach(option => option.addEventListener('click', () => {
    if (suggestion && message.value === suggestion) {
      message.value = '';
      suggestion = '';
    }
    form.dispatchEvent(new Event('input'));
  }));
  document.querySelectorAll('[data-inquiry]').forEach(link => link.addEventListener('click', () => {
    const key = link.dataset.inquiry;
    const topic = inquiryTopics[key] || 'ИИ-ассистент под заказ';
    const option = previewOptions.find(item => item.dataset.previewTopic === topic);
    if (!option || option.disabled) return;
    if (!option.classList.contains('is-active')) option.click();
    if (!message.value.trim() || message.value === suggestion) {
      suggestion = inquiries[key] + ' ';
      message.value = suggestion;
      message.dispatchEvent(new Event('input', { bubbles: true }));
    }
    goal(key === 'enterprise' ? 'enterprise_interest' : key === 'cameras' ? 'camera_interest' : 'custom_ai_interest');
  }));
})();

// Same-origin performance sample. No URL, referrer, identifiers or cookies.
;(() => {
  if (location.protocol !== 'https:' || !['platerra.ru','leo4.ru','l4desk.ru'].includes(location.hostname) ||
      navigator.webdriver || navigator.doNotTrack === '1' || navigator.globalPrivacyControl ||
      document.visibilityState !== 'visible' || !window.PerformanceObserver) return;
  const nav = performance.getEntriesByType('navigation')[0];
  if (!nav || nav.type === 'back_forward' || nav.activationStart > 0) return;
  let largest = 0;
  let sent = false;
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) largest = entry.startTime;
  });
  if (PerformanceObserver.supportedEntryTypes?.includes('largest-contentful-paint')) {
    observer.observe({type:'largest-contentful-paint', buffered:true});
  }
  const elapsed = ms => Math.min(120000, Math.max(0, Math.round(ms || 0)));
  const group = location.pathname === '/' ? 0 : location.pathname.startsWith('/solutions/') ? 1 :
    location.pathname.startsWith('/cases/') ? 2 : location.pathname === '/contacts/' ? 3 : 4;
  function report() {
    if (sent) return;
    sent = true;
    for (const entry of observer.takeRecords()) largest = entry.startTime;
    observer.disconnect();
    const first = performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
    const values = [group, innerWidth < 768 ? 1 : 0, nav.domainLookupEnd - nav.domainLookupStart,
      nav.connectEnd - nav.connectStart, nav.secureConnectionStart ? nav.connectEnd - nav.secureConnectionStart : 0,
      nav.responseStart, first, largest, nav.loadEventEnd];
    fetch('/__perf', { method:'POST', credentials:'omit', referrerPolicy:'no-referrer', mode:'same-origin',
      cache:'no-store', keepalive:true, headers:{'X-Page-Perf':values.map(elapsed).join(',')} }).catch(() => {});
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') report(); });
  window.addEventListener('pagehide', report, {once:true});
  setTimeout(report, 15000);
})();

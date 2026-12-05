(function () {
  const statusElement = document.querySelector('[data-status]');
  const breakdownElement = document.querySelector('[data-breakdown]');
  const helpElement = document.querySelector('[data-help]');
  const successElement = document.querySelector('[data-success]');
  const successMessageElement = document.querySelector('[data-success-message]');
  const orderReferenceElement = document.querySelector('[data-order-reference]');
  const orderIdElement = document.querySelector('[data-order-id]');
  const orderId = new URLSearchParams(location.search).get('orderId');
  const successReturn = location.pathname.endsWith('/success');
  const messages = {
    SUCCEEDED: 'გადახდა ბანკის სერვერზე დადასტურდა.',
    FAILED: 'ბანკმა გადახდა უარყო ან მისი ვადა ამოიწურა. ნივთი გაყიდულად არ მოინიშნა.',
    CANCELLED: 'გადახდა გაუქმდა. თანხა არ დადასტურებულა და ნივთი გაყიდულად არ მოინიშნა.',
    REFUNDED: 'გადახდა დაბრუნებულია.',
    PROCESSING: 'გადახდა ჯერ მუშავდება. ეს გვერდი სტატუსს პერიოდულად გადაამოწმებს.'
  };
  const errorMessages = {
    invalid_authentication: 'ანგარიშის დადასტურება ვერ მოხერხდა. ხელახლა შედი ანგარიშში.',
    invalid_order_id: 'შეკვეთის კოდი არასწორია.',
    payment_not_found: 'ამ ანგარიშზე შესაბამისი გადახდა ვერ მოიძებნა.',
    guest_email_required: 'სტუმრის გადახდისთვის შეიყვანე სწორი ელფოსტა.',
    payment_amount_mismatch: 'ბანკის მიერ დადასტურებული თანხა შეკვეთის თანხას არ ემთხვევა. დაუკავშირდი მხარდაჭერას.',
    payment_currency_mismatch: 'ბანკის მიერ დადასტურებული ვალუტა GEL არ არის. დაუკავშირდი მხარდაჭერას.'
  };
  const money = value => `${Number(value).toFixed(2)} ₾`;

  if (!statusElement || !breakdownElement || !helpElement) {
    console.error('Payment result page is missing required status elements.');
    return;
  }

  function showBreakdown(data) {
    const entries = [
      ['ნივთის ფასი', data.itemPrice],
      ['მიწოდება', data.deliveryFee],
      ['პლატფორმის საკომისიო', data.platformCommission],
      ['გამყიდველის წმინდა წილი', data.sellerNetAmount],
      ['სულ ჩამოჭრილი', data.totalChargedAmount]
    ];
    const amounts = entries.map(([, amount]) => Number(amount));
    if (amounts.some(amount => !Number.isFinite(amount) || amount < 0)) {
      throw new Error('სერვერისგან მიღებული გადახდის შეჯამება არასწორია.');
    }
    breakdownElement.innerHTML = entries.map(([label, amount]) =>
      `<dt>${label}</dt><dd>${money(amount)}</dd>`).join('');
    breakdownElement.hidden = false;
  }

  function getUser() {
    if (!window.firebase?.auth || !window.firebase.apps?.length || window.DropZoneFirebaseStatus?.ready === false) {
      return Promise.resolve(null);
    }
    let auth;
    try {
      auth = window.firebase.auth();
    } catch {
      return Promise.resolve(null);
    }
    return new Promise(resolve => {
      let unsubscribe = () => {};
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        callback(value);
      };
      unsubscribe = auth.onAuthStateChanged(
        user => finish(resolve, user),
        () => finish(resolve, null)
      );
      if (settled) unsubscribe();
    });
  }

  async function refreshStatus() {
    if (!orderId) throw Object.assign(new Error('შეკვეთის კოდი ვერ მოიძებნა.'), { code: 'invalid_order_id' });
    const user = await getUser();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const headers = {};
      if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
      const response = await fetch(`/api/payments/status?orderId=${encodeURIComponent(orderId)}`, {
        headers,
        cache: 'no-store'
      });
      let result;
      try {
        result = await response.json();
      } catch {
        throw new Error('გადახდის სერვერიდან სწორი პასუხი ვერ მივიღეთ.');
      }
      if (!response.ok) {
        throw Object.assign(new Error(errorMessages[result?.error] || 'გადახდის სტატუსის ჩატვირთვა ვერ მოხერხდა.'), {
          code: result?.error || 'payment_status_request_failed',
          status: response.status
        });
      }
      const status = String(result?.status || '').toUpperCase();
      statusElement.textContent = messages[status] || messages.PROCESSING;
      showBreakdown(result);
      if (orderIdElement) orderIdElement.textContent = result.orderId || orderId;
      if (status === 'SUCCEEDED') {
        if (successElement) successElement.hidden = false;
        if (successMessageElement) {
          successMessageElement.textContent = 'ბანკის გადახდა სერვერზე დადასტურდა.';
        }
        statusElement.hidden = true;
        if (orderReferenceElement) orderReferenceElement.hidden = false;
        helpElement.textContent = 'შეკვეთა დადასტურებულია. შეკვეთის დეტალები შენს ანგარიშში შეგიძლია ნახო.';
        try {
          window.localStorage?.setItem('dz-cart', '[]');
        } catch (error) {
          console.warn('Unable to clear the local cart after verified payment.', error);
        }
        return;
      }
      if (status !== 'PROCESSING') {
        helpElement.textContent = status === 'FAILED' || status === 'CANCELLED'
          ? 'შეგიძლია შეკვეთის გაფორმება თავიდან სცადო. თუ თანხა ჩამოგეჭრა, მხარდაჭერას მიაწოდე შეკვეთის კოდი.'
          : 'თუ თანხა ჩამოგეჭრა, მხარდაჭერას მიაწოდე შეკვეთის კოდი.';
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    helpElement.textContent = 'დადასტურება ჭიანურდება. მოგვიანებით განაახლე გვერდი; გადამისამართება გადახდის დადასტურებად არ ითვლება.';
  }

  refreshStatus().catch(error => {
    console.error('Unable to verify payment result.', error);
    statusElement.textContent = successReturn
      ? 'გადახდა ჯერ ვერ დადასტურდა.'
      : 'შედეგი ჯერ ვერ დადასტურდა.';
    helpElement.textContent = errorMessages[error?.code]
      || (error instanceof TypeError
        ? 'გადახდის სერვერთან დაკავშირება ვერ მოხერხდა. შეამოწმე ინტერნეტი და სცადე თავიდან.'
        : error.message || 'გადახდის სტატუსის ჩატვირთვა ვერ მოხერხდა.');
  });
})();

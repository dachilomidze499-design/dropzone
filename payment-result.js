(function () {
  const statusElement = document.querySelector('[data-status]');
  const breakdownElement = document.querySelector('[data-breakdown]');
  const helpElement = document.querySelector('[data-help]');
  const orderId = new URLSearchParams(location.search).get('orderId');
  const successReturn = location.pathname.endsWith('/success');
  const messages = {
    SUCCEEDED: 'გადახდა ბანკის სერვერზე დადასტურდა.',
    FAILED: 'ბანკმა გადახდა უარყო ან მისი ვადა ამოიწურა.',
    REFUNDED: 'გადახდა დაბრუნებულია.',
    PROCESSING: 'გადახდა ჯერ მუშავდება. ეს გვერდი სტატუსს პერიოდულად გადაამოწმებს.'
  };
  const money = value => `${Number(value).toFixed(2)} ₾`;

  function showBreakdown(data) {
    const entries = [
      ['ნივთის ფასი', data.itemPrice],
      ['მიწოდება', data.deliveryFee],
      ['პლატფორმის საკომისიო', data.platformCommission],
      ['გამყიდველის წმინდა წილი', data.sellerNetAmount],
      ['სულ ჩამოჭრილი', data.totalChargedAmount]
    ];
    breakdownElement.innerHTML = entries.map(([label, amount]) =>
      `<dt>${label}</dt><dd>${money(amount)}</dd>`).join('');
    breakdownElement.hidden = false;
  }

  async function getUser() {
    if (!window.firebase?.auth) return null;
    return new Promise(resolve => {
      const unsubscribe = firebase.auth().onAuthStateChanged(user => {
        unsubscribe();
        resolve(user);
      }, () => resolve(null));
    });
  }

  async function refreshStatus() {
    if (!orderId) throw new Error('შეკვეთის კოდი ვერ მოიძებნა.');
    const user = await getUser();
    if (!user) throw new Error('გადახდის სტატუსის სანახავად იმ ანგარიშში შედი, რომლითაც შეკვეთა გააფორმე.');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await fetch(`/api/payments/status?orderId=${encodeURIComponent(orderId)}`, {
        headers: { Authorization: `Bearer ${await user.getIdToken()}` },
        cache: 'no-store'
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'გადახდის სტატუსის ჩატვირთვა ვერ მოხერხდა.');
      statusElement.textContent = messages[result.status] || messages.PROCESSING;
      showBreakdown(result);
      if (result.status !== 'PROCESSING') {
        helpElement.textContent = result.status === 'SUCCEEDED'
          ? 'შეკვეთის დადასტურება და ბალანსის განახლება მხოლოდ ბანკის დადასტურების შემდეგ მოხდა.'
          : 'თუ თანხა ჩამოგეჭრა, მხარდაჭერას მიაწოდე შეკვეთის კოდი.';
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    helpElement.textContent = 'დადასტურება ჭიანურდება. მოგვიანებით განაახლე გვერდი; გადამისამართება გადახდის დადასტურებად არ ითვლება.';
  }

  refreshStatus().catch(error => {
    statusElement.textContent = successReturn
      ? 'გადახდა ჯერ ვერ დადასტურდა.'
      : 'შედეგი ჯერ ვერ დადასტურდა.';
    helpElement.textContent = error.message || 'გადახდის სტატუსის ჩატვირთვა ვერ მოხერხდა.';
  });
})();

const status = document.querySelector('.copy-status');

if (navigator.clipboard) {
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.hidden = false;
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(document.getElementById(button.dataset.copy).textContent);
        button.textContent = '已复制';
        status.textContent = `已${button.getAttribute('aria-label')}。`;
      } catch {
        button.textContent = '复制';
        status.textContent = '无法访问剪贴板，请选中命令并手动复制。';
      }
    });
    button.addEventListener('blur', () => { button.textContent = '复制'; });
  }
}

globalThis.bindWalletPull = ({ refresh, onError, enabled = () => true, exclude = '.table-wrap, input, select, textarea' }) => {
  const $ = selector => document.querySelector(selector);
  const pullStatus = $('#wallet-pull-status');
  const pullIndicator = $('#wallet-pull-indicator');
  const pullContent = document.querySelector('.wallet-pull-content');
  function showWalletPull(distance = 0, refreshing = false) {
    const offset = Math.min(distance * 0.55, 64);
    pullContent.style.setProperty('--wallet-pull-offset', offset + 'px');
    pullIndicator.style.setProperty('--wallet-pull-offset', offset + 'px');
    pullIndicator.style.setProperty('--wallet-pull-angle', distance * 1.25 + 'deg');
    const state = refreshing ? 'refreshing' : distance ? 'dragging' : 'idle';
    pullContent.dataset.pull = pullIndicator.dataset.pull = state;
  }
  const pullThreshold = 72;
  let pullStart, pullDistance = 0, pullRefreshing = false;
  function resetWalletPull() {
    pullStart = undefined;
    pullDistance = 0;
    if (!pullRefreshing) {
      showWalletPull();
      pullStatus.textContent = '';
    }
  }
  function dismiss() {
    resetWalletPull();
    showWalletPull();
    pullStatus.textContent = '';
  }
  document.addEventListener('touchstart', event => {
    resetWalletPull();
    if (!enabled() || pullRefreshing || window.scrollY > 0 || event.touches.length !== 1 ||
        document.querySelector('dialog[open]') || !event.target.closest('.wallet-pull-content') ||
        event.target.closest(exclude)) return;
    const {clientX, clientY} = event.touches[0];
    pullStart = {clientX, clientY};
  }, {passive: true});
  document.addEventListener('touchmove', event => {
    if (!pullStart) return;
    const {clientX, clientY} = event.touches[0];
    const distance = clientY - pullStart.clientY;
    if (event.touches.length !== 1 || window.scrollY > 0 ||
        distance < -8 || Math.abs(clientX - pullStart.clientX) > Math.max(8, distance)) {
      resetWalletPull();
      return;
    }
    if (distance <= 8 && !pullDistance) return;
    if (event.cancelable) event.preventDefault();
    pullDistance = Math.max(0, distance);
    showWalletPull(pullDistance);
    const label = pullDistance >= pullThreshold ? 'Release to refresh' : 'Pull to refresh';
    if (pullStatus.textContent !== label) pullStatus.textContent = label;
  }, {passive: false});
  document.addEventListener('touchcancel', resetWalletPull, {passive: true});
  document.addEventListener('touchend', async () => {
    const shouldRefresh = pullDistance >= pullThreshold && !pullRefreshing;
    if (!shouldRefresh) {
      resetWalletPull();
      return;
    }
    pullRefreshing = true;
    showWalletPull(100, true);
    resetWalletPull();
    pullStatus.textContent = 'Refreshing wallet…';
    try {
      await refresh();
    } catch (error) {
      onError(error);
    } finally {
      pullRefreshing = false;
      resetWalletPull();
    }
  }, {passive: true});
  return dismiss;
};

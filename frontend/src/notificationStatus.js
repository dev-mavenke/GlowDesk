export function notificationStatus(item) {
  const state = item.delivery_status || item.status;
  const labels = {
    sent: item.delivery_status ? 'Sent by WhatsApp' : item.channel === 'whatsapp' ? 'Accepted by WhatsApp provider' : 'Accepted by SMS provider',
    delivered: 'Delivered',
    read: 'Read',
    failed: 'Failed',
    unknown: 'Delivery uncertain',
    queued: 'Queued',
    sending: 'Sending',
    cancelled: 'Cancelled',
  };
  return {
    state,
    label: labels[state] || String(state || 'unknown').replaceAll('_', ' '),
    detail: state === 'unknown' ? 'The request may have reached WhatsApp. Reconcile with the provider before retrying.' : '',
  };
}

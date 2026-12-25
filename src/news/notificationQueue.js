'use strict';

function planNotification(article, store) {
  if (article.category !== 'breaking' || article.notifyPush !== true) {
    return {
      action: 'none',
      reason: 'standard_news_no_push',
    };
  }
  if (store.hasNotificationRecord(article.id) && store.state.notifications[article.id]?.sentAt) {
    return {
      action: 'none',
      reason: 'already_sent',
    };
  }
  if (store.hasNotificationRecord(article.id) && store.state.notifications[article.id]?.queuedAt) {
    return {
      action: 'none',
      reason: 'already_queued',
    };
  }
  return {
    action: 'queue',
    reason: 'breaking_news',
  };
}

function queueBreakingNotification(article, store) {
  const plan = planNotification(article, store);
  if (plan.action !== 'queue') return plan;
  store.recordNotificationIntent(article, { queued: true, sent: false });
  return {
    ...plan,
    delivered: false,
    deliveryReason: 'phase2_fcm_not_implemented',
  };
}

module.exports = {
  planNotification,
  queueBreakingNotification,
};

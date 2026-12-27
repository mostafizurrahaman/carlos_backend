const Services = require("./services.model");
const { Bids } = require("../bid/bid.model");
const { ENUM_SERVICE_STATUS } = require("../../../utils/enums");
const { NotificationService } = require("../notification/notification.service");

const PAYMENT_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const CHECK_INTERVAL_MS = 60 * 1000; // 1 minute

const unpaidFilter = (cutoff) => ({
  confirmedAt: { $ne: null, $lte: cutoff },
  confirmedPartner: { $ne: null },
  paymentStatus: "pending",
  status: { $in: [ENUM_SERVICE_STATUS.PENDING, ENUM_SERVICE_STATUS.ACCEPTED] },
});

// Reopens the service for other offers. The filter is checked again inside the update, so a
// payment that lands in between is never reverted and each timeout is handled only once.
// Returns the service as it was before the reset, or null if there was nothing to revert.
const revertUnpaidService = async (serviceId, cutoff) => {
  const previous = await Services.findOneAndUpdate(
    { _id: serviceId, ...unpaidFilter(cutoff) },
    {
      $set: {
        confirmedPartner: null,
        confirmedAt: null,
        winBid: null,
        transactionId: null,
        status: ENUM_SERVICE_STATUS.PENDING,
      },
    },
    { new: false },
  );
  if (!previous) return null;

  await Bids.updateMany({ service: serviceId }, { $set: { status: "Pending" } });
  return previous;
};

const notifyPaymentTimeout = async (service) => {
  // move: the customer pays. sell: the partner (buyer) pays.
  const partnerPays = service.mainService === "sell";

  await NotificationService.sendNotification({
    title: {
      eng: "Payment Timeout - Offer Cancelled",
      span: "Tiempo de pago agotado - Oferta cancelada",
    },
    message: partnerPays
      ? {
          eng: "The buyer did not complete the payment within 1 hour. You can now accept other offers.",
          span: "El comprador no completó el pago en 1 hora. Ahora puedes aceptar otras ofertas.",
        }
      : {
          eng: "Your payment was not completed within 1 hour, so the offer was cancelled. You can accept an offer again.",
          span: "Tu pago no se completó en 1 hora, por lo que la oferta fue cancelada. Puedes volver a aceptar una oferta.",
        },
    user: service.user,
    userType: "User",
    getId: service._id,
    types: "payment_timeout",
  });

  await NotificationService.sendNotification({
    title: {
      eng: "Payment Failed - Offer Lost",
      span: "Pago fallido - Oferta perdida",
    },
    message: partnerPays
      ? {
          eng: "Your payment was not completed within the time limit. The offer has been cancelled.",
          span: "Tu pago no se completó en el tiempo límite. La oferta ha sido cancelada.",
        }
      : {
          eng: "The customer did not complete the payment within the time limit. The offer has been cancelled.",
          span: "El cliente no completó el pago en el tiempo límite. La oferta ha sido cancelada.",
        },
    user: service.confirmedPartner,
    userType: "Partner",
    getId: service._id,
    types: "payment_failed",
  });
};

// Cancels confirmed services that were not paid within 1 hour and tells both parties
const checkPaymentTimeout = async () => {
  try {
    const cutoff = new Date(Date.now() - PAYMENT_WINDOW_MS);
    const expired = await Services.find(unpaidFilter(cutoff)).select("_id");

    for (const { _id } of expired) {
      const service = await revertUnpaidService(_id, cutoff);
      if (!service) continue;
      console.log(`[Payment Timeout] Service ${_id} reset to accept other offers`);
      await notifyPaymentTimeout(service);
    }
  } catch (error) {
    console.error("[Payment Timeout] Error checking payment timeout:", error.message);
  }
};

const startPaymentTimeoutChecker = () => {
  console.log("[Payment Timeout] Starting payment timeout checker...");
  checkPaymentTimeout();
  return setInterval(checkPaymentTimeout, CHECK_INTERVAL_MS);
};

module.exports = {
  checkPaymentTimeout,
  startPaymentTimeoutChecker,
};

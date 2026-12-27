const { default: axios } = require("axios");
const config = require("../../../config");

// High-importance channel created by the Android app (MainActivity.kt). On Android 8+ the
// sound and banner come from the channel. App versions without it use OneSignal's default.
const ANDROID_CHANNEL_ID = "xmoveit_alerts";


const sendNotificationOnesignal = async (playerIds, title, message, types, getId, notice, serviceId) => {
  let router = "";
  const isClaim = typeof types === "string" && types.includes("claim");

  console.log("===||= sendNotificationOnesignal =||===", types)

  switch (types) {
    case "service":
    case "payment_timeout":
    case "payment_failed":
      router = "serviceDetails";
      break;
    case "service_payment":
      router = "service_payment";
      break;
    case "reschedule":
      router = "reschedule";
      break;
    case "none":
      router = "getNotification";
      break;
    case "notice":
      router = "notificationNotice";
      break;
    case "new-message":
      router = "getNewMassage";
      break;
    case "ongoing":
      router = "getOnGoing";
      break;
    case "complete-status":
      router = "getCompleteService";
      break;
    case "ticket":
      router = "getTicket";
      break;
    default:
      if (isClaim) {
        router = "claim";
      } else {
        console.warn("Unknown notification type:", types);
      }
  }

  const data = {
    app_id: config.onesignal.app_id,
    // OneSignal picks the text by the phone's language and falls back to English
    contents: { en: message.eng, ...(message.span && { es: message.span }) },
    headings: { en: title.eng, ...(title.span && { es: title.span }) },
    include_player_ids: playerIds,
    // High priority so Android wakes the device (lock screen / app minimized / Doze),
    // shows the heads-up banner and plays the default sound; public so the text shows on the lock screen.
    priority: 10,
    android_visibility: 1,
    existing_android_channel_id: ANDROID_CHANNEL_ID,
    ios_sound: "default",
    data: {
      route: router,
      getId: getId ? String(getId) : "",
      notice: notice || "",
      ...(serviceId || isClaim
        ? { serviceId: String(serviceId || getId || "") }
        : {}),
      // The app opens the admin chat only when serviceId is present and empty
      ...(types === "new-message" && !serviceId ? { serviceId: "" } : {}),
    }
  };

  const headers = {
    'Authorization': `Basic ${config.onesignal.api_key}`,
    'Content-Type': 'application/json'
  };

  try {
    const response = await axios.post(
      `${config.onesignal.onesignal_url}/api/v1/notifications`,
      data,
      { headers }
    );
    console.log("========= Send Notification Successfully=========:", response.data)
  } catch (error) {
    // Never log the whole axios error: it contains the API key header
    console.error('Error sending notification:', error.response?.data || error.message);
  }
};

module.exports = { sendNotificationOnesignal };

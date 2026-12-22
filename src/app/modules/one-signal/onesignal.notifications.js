const { default: axios } = require("axios");
const config = require("../../../config");


const sendNotificationOnesignal = async (playerIds, title, message, types, getId, notice, serviceId) => {
  let router = "";
  const isClaim = typeof types === "string" && types.includes("claim");

  console.log("===||= sendNotificationOnesignal =||===", types)

  switch (types) {
    case "service":
      router = "serviceDetails";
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
    contents: { en: message.eng },
    headings: { en: title.eng },
    include_player_ids: playerIds,
    // High priority so Android wakes the device (lock screen / app minimized / Doze),
    // shows the heads-up banner and plays the default sound; public so the text shows on the lock screen.
    priority: 10,
    android_visibility: 1,
    ios_sound: "default",
    data: {
      route: router,
      getId: getId ? String(getId) : "",
      notice: notice || "",
      ...(serviceId || isClaim
        ? { serviceId: String(serviceId || getId || "") }
        : {}),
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
    console.error('Error sending notification:', error);
  }
};

module.exports = { sendNotificationOnesignal };

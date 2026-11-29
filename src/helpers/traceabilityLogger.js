// src/helpers/traceabilityLogger.js
const {
  SystemTraceabilityLog,
} = require("../app/modules/manage/legalAgreement.model");

const recordTraceability = async ({
  actorId,
  actorRole,
  actorEmail,
  actionType,
  targetEntity = null,
  targetId = null,
  ipAddress = null,
  deviceInfo = null,
  metaData = {},
  req = null,
}) => {
  // Callers can pass the Express request instead of resolving IP / device themselves
  if (req) {
    const forwarded = req.headers?.["x-forwarded-for"];
    ipAddress =
      ipAddress ||
      (forwarded ? String(forwarded).split(",")[0].trim() : null) ||
      req.ip ||
      req.socket?.remoteAddress ||
      null;
    deviceInfo = deviceInfo || req.headers?.["user-agent"] || null;
  }
  try {
    await SystemTraceabilityLog.create({
      actorId,
      actorRole,
      actorEmail,
      actionType,
      targetEntity,
      targetId,
      ipAddress,
      deviceInfo,
      metaData,
    });
  } catch (err) {
    console.error("[Traceability Error]:", err.message);
  }
};

module.exports = { recordTraceability };

const Services = require("../services/services.model");
const { ENUM_USER_ROLE } = require("../../../utils/enums");

const isAdmin = (role) => role === ENUM_USER_ROLE.ADMIN || role === ENUM_USER_ROLE.SUPER_ADMIN;

const isParticipant = (conversation, userId) =>
  (conversation?.participants || []).some((id) => String(id) === String(userId));

/** Admins, people already in the conversation, the job's owner, or its confirmed partner. */
const canAccessServiceChat = async ({ userId, role, conversation, serviceId }) => {
  if (isAdmin(role) || isParticipant(conversation, userId)) return true;
  const service = await Services.findById(serviceId).select("user confirmedPartner").lean();
  if (!service) return false;
  // Before anyone has written, a partner may open the chat about a job that has no partner yet
  if (!conversation && role === ENUM_USER_ROLE.PARTNER && !service.confirmedPartner) return true;
  return [service.user, service.confirmedPartner].some((id) => id && String(id) === String(userId));
};

module.exports = { isAdmin, isParticipant, canAccessServiceChat };

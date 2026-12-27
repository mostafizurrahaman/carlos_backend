const config = require("../config");
const Auth = require("../app/modules/auth/auth.model");
const Admin = require("../app/modules/admin/admin.model");
const { jwtHelpers } = require("../helpers/jwtHelpers");
const { ENUM_USER_ROLE, ENUM_ADMIN_ACCESS } = require("../utils/enums");

const ADMIN_ROLES = [ENUM_USER_ROLE.ADMIN, ENUM_USER_ROLE.SUPER_ADMIN];
const isAdminRole = (role) => ADMIN_ROLES.includes(role);

/**
 * Decides who a socket belongs to from its login token, never from ?id=&role=.
 * Clients send it as `auth: { token }`.
 *
 * SOCKET_ALLOW_LEGACY=true still lets users and partners in without a token, for app
 * versions that do not send one yet. Remove it once those versions are gone.
 */
const socketAuth = async (socket, next) => {
  try {
    const { id, role } = socket.handshake.query;
    const token = socket.handshake.auth?.token;

    if (!token) {
      const legacyAllowed =
        config.socket_allow_legacy &&
        [ENUM_USER_ROLE.USER, ENUM_USER_ROLE.PARTNER].includes(role) &&
        typeof id === "string" && id && id !== "null";
      if (!legacyAllowed) return next(new Error("unauthorized"));
      socket.data.user = { userId: id, role };
      return next();
    }

    const { authId, userId, role: tokenRole } = jwtHelpers.verifyToken(token, config.jwt.secret);
    const account = await Auth.findById(authId).select("is_block").lean();
    if (!account || account.is_block || !userId || !ENUM_USER_ROLE[tokenRole]) {
      return next(new Error("unauthorized"));
    }
    socket.data.user = { userId: String(userId), role: tokenRole };

    // An admin reviewing a conversation listens to a participant's room, read-only
    if (isAdminRole(tokenRole) && typeof id === "string" && id && id !== String(userId)) {
      const admin = await Admin.findById(userId).lean();
      if (admin?.[ENUM_ADMIN_ACCESS.ACC_TO_REVIEW_CONVERSATION]) socket.data.observe = id;
    }
    next();
  } catch (error) {
    next(new Error("unauthorized"));
  }
};

module.exports = { socketAuth, isAdminRole };

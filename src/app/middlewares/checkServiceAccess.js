const httpStatus = require("http-status");
const { isValidObjectId } = require("mongoose");
const ApiError = require("../../errors/ApiError");
const Services = require("../modules/services/services.model");
const { ENUM_USER_ROLE } = require("../../utils/enums");

const SERVICE_PARTY = { OWNER: "owner", PARTNER: "partner" };

/**
 * Lets the request through only for the given parties of the service: the user who
 * posted it and/or the partner confirmed on it. Admins always pass. Use after auth().
 */
const checkServiceAccess = (...parties) => async (req, res, next) => {
  try {
    const serviceId = req.params.serviceId || req.query.serviceId;
    if (typeof serviceId !== "string" || !isValidObjectId(serviceId)) {
      throw new ApiError(httpStatus.BAD_REQUEST, "A valid serviceId is required.");
    }

    const service = await Services.findById(serviceId).select("user confirmedPartner").lean();
    if (!service) {
      throw new ApiError(httpStatus.NOT_FOUND, "Service not found");
    }

    const { role, userId } = req.user;
    const isAdmin = role === ENUM_USER_ROLE.ADMIN || role === ENUM_USER_ROLE.SUPER_ADMIN;
    const isOwner =
      role === ENUM_USER_ROLE.USER && String(service.user) === String(userId);
    const isPartner =
      role === ENUM_USER_ROLE.PARTNER &&
      !!service.confirmedPartner &&
      String(service.confirmedPartner) === String(userId);

    const allowed =
      isAdmin ||
      (parties.includes(SERVICE_PARTY.OWNER) && isOwner) ||
      (parties.includes(SERVICE_PARTY.PARTNER) && isPartner);
    if (!allowed) {
      throw new ApiError(httpStatus.FORBIDDEN, "You do not have access to this service.");
    }

    next();
  } catch (error) {
    next(error);
  }
};

module.exports = { checkServiceAccess, SERVICE_PARTY };

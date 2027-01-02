const QueryBuilder = require("../../../builder/queryBuilder");
const ApiError = require("../../../errors/ApiError");
const Services = require("./services.model");
const httpStatus = require("http-status");
const Partner = require("../partner/partner.model");
const config = require("../../../config");
const stripe = require("stripe")(config.stripe.stripe_secret_key);
const {
  ENUM_SERVICE_STATUS,
  ENUM_SERVICE_TYPE,
  ENUM_USER_ROLE,
  ENUM_SOCKET_EVENT,
} = require("../../../utils/enums");
const Variable = require("../variable/variable.model");
const { Transaction, StripeAccount } = require("../payment/payment.model");
const { Bids, FileClaim } = require("../bid/bid.model");
const { calculateCategoryMarkup, getUserFacingPrice } = require("../../../helpers/calculateCategoryMarkup");
const { deriveClaimStatus, fillMissingClaimStatus, NO_CLAIM_FILTER } = require("../../../helpers/claimStatus");
const User = require("../user/user.model");
const { NotificationService } = require("../notification/notification.service");
const { statusLabel } = require("../../../helpers/serviceStatusLabel");
const VariableCount = require("../variable/variable.count");
const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const timezone = require('dayjs/plugin/timezone');
const { DateTime } = require("luxon");

dayjs.extend(utc);
dayjs.extend(timezone);

const cron = require("node-cron");
const logger = console;

// Cache for surcharge variable to reduce database hits
let surchargeCache = {
  value: null,
  expiry: 0
};

const getSurcharge = async () => {
  const now = Date.now();
  if (surchargeCache.value !== null && surchargeCache.expiry > now) {
    return surchargeCache.value;
  }
  const variable = await Variable.findOne().select("surcharge").lean();
  const surcharge = Number(variable?.surcharge || 0);
  surchargeCache = {
    value: surcharge,
    expiry: now + 5 * 60 * 1000 // Cache for 5 minutes
  };
  return surcharge;
};

const parseDateTime = (dateStr, timeStr) => {
  if (!dateStr || !timeStr) return null;
  // Handle "hh:mm AM/PM" format
  const parts = timeStr.split(" ");
  if (parts.length !== 2) return null;

  const [time, modifier] = parts;
  const [hourStr, minuteStr] = time.split(":");
  let hour = parseInt(hourStr, 10) || 0;
  const minute = parseInt(minuteStr, 10) || 0;

  if (modifier === 'PM' && hour < 12) hour += 12;
  if (modifier === 'AM' && hour === 12) hour = 0;

  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return null;

  date.setHours(hour);
  date.setMinutes(minute);
  date.setSeconds(0);
  date.setMilliseconds(0);
  return date;
};

// ===========================
// Check for expired services every minute
cron.schedule("* * * * *", async () => {
  try {
    const now = new Date();

    const expiredServices = await Services.find({
      deadline_utc: { $lte: now },
      confirmedPartner: null,
      bidTimeExtended: false
    }).select("_id bids status bidTimeExtended");

    for (const service of expiredServices) {
      if (!service.bids || service.bids.length === 0) {

        await Services.findByIdAndUpdate(service._id, {
          $set: { status: ENUM_SERVICE_STATUS.CANCEL, bidTimeExtended: true }
        });
        logger.info(`Service ${service._id} cancelled (expired with no bids)`);
      } else {

        await Services.findByIdAndUpdate(service._id, {
          $set: { bidTimeExtended: true }
        });
        logger.info(`Service ${service._id} marked as bidTimeExtended (expired with bids)`);
      }
    }
  } catch (error) {
    logger.error("Expired services cron failed:", error);
  }
});

// =USER============================= 
const validateInputs = (data, image) => {
  const requiredFields = [
    "service", "category", "scheduleDate", "scheduleTime", "numberOfItems", "weightKG", "description", "deadlineDate", "deadlineTime",
    "isLoaderNeeded", "loadFloorNo", "loadingAddress", "loadLongitude",
    "loadLatitude", "mainService",
    "startDate", // start
    "endDate" // end
  ];

  for (const field of requiredFields) {
    if (!data[field]) {
      throw new ApiError(400, `${field} is required.`);
    }
  }

  const validServices = {
    move: ["Goods", "Waste"],
    sell: ["Second-hand items", "Recyclable materials"]
  };

  const validServiceForMain = validServices[data.mainService];
  if (!validServiceForMain.includes(data.service)) {
    throw new ApiError(400, `For ${data.mainService}, you must choose between ${validServiceForMain.join(' or ')}.`);
  }

  if (!image?.length) {
    throw new ApiError(400, "At least one image is required.");
  }

  const images = Array.isArray(image) ? image.map(file => `/images/services/${file.filename}`) : [];

  const timePattern = /^(0[1-9]|1[0-2]):[0-5][0-9] (AM|PM)$/;

  if (!timePattern.test(data.scheduleTime)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid scheduleTime format. Please use hh:mm AM/PM.");
  }

  if (!timePattern.test(data.scheduleTime)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid scheduleTime format. Please use hh:mm AM/PM.");
  }

  return images;
};

// ==============================================
function convertToDeadlineUTC(deadlineDate, deadlineTime, timezone) {
  try {
    let dateStr = "";
    if (typeof deadlineDate === "string") {
      if (deadlineDate.includes("T")) {
        dateStr = DateTime.fromISO(deadlineDate).setZone(timezone).toFormat("yyyy-MM-dd");
      } else {
        dateStr = deadlineDate.split(" ")[0]; // Just use the date part
      }
    } else if (deadlineDate instanceof Date) {
      dateStr = DateTime.fromJSDate(deadlineDate).setZone(timezone).toFormat("yyyy-MM-dd");
    } else {
      dateStr = String(deadlineDate).split("T")[0];
    }

    const combined = `${dateStr} ${deadlineTime}`;

    let parsed = DateTime.fromFormat(combined, "yyyy-MM-dd hh:mm a", {
      zone: timezone,
    });

    // 24-hour format fallback ("23:30")
    if (!parsed.isValid) {
      parsed = DateTime.fromFormat(combined, "yyyy-MM-dd HH:mm", {
        zone: timezone,
      });
    }

    if (!parsed.isValid) {
      console.warn(`⚠️  deadline_utc parse failed: "${combined}" (${timezone})`);
      return null;
    }

    return parsed.toUTC().toJSDate();
  } catch (err) {
    console.error("convertToDeadlineUTC error:", err.message);
    return null;
  }
}

// ============================================
const createPostDB = async (req) => {
  try {
    const { userId } = req.user;
    const { image } = req.files || {};
    const data = req.body;

    if (data?.mainService === "sell") {
      const bankAccount = await StripeAccount.findOne({ user: userId });

      if (!bankAccount || !bankAccount?.stripeAccountId || !bankAccount?.externalAccountId) {
        throw new ApiError(httpStatus.BAD_REQUEST, "Please add your bank information in your profile.");
      }

      try {
        const stripeAccount = await stripe.accounts.retrieve(bankAccount?.stripeAccountId);

        if (!stripeAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Unable to find or validate your bank account.");
        }

        const externalAccount = stripeAccount.external_accounts?.data?.find(
          (account) => account.id === bankAccount.externalAccountId
        );

        if (!externalAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Please add your bank information.");
        }

      } catch (error) {
        throw new ApiError(httpStatus.BAD_REQUEST, `Error validating bank account: ${error.message}`);
      }
    }

    const images = validateInputs(data, image);

    const distance = Number(data.distance);
    const formattedDistance = parseFloat(distance?.toFixed(3));

    console.log("=|= data from App|=|", data.deadlineDate, data.deadlineTime, "timezone", data.timezone);

    if (!data.timezone) {
      throw new ApiError(400, "Timezone is required");
    }

    const deadline_utc = convertToDeadlineUTC(
      data.deadlineDate,
      data.deadlineTime,
      data.timezone || "UTC"
    );

    console.log("=|= deadline_utc", deadline_utc);

    if (!deadline_utc) {
      throw new ApiError(400, "Invalid deadlineDate or deadlineTime format.");
    }

    const currentTime = new Date();
    const fiftyMinutesFromNow = new Date(currentTime.getTime() + 50 * 60 * 1000);

    if (deadline_utc < fiftyMinutesFromNow) {
      throw new ApiError(400, "La fecha límite debe ser al menos 50 minutos posterior a la hora actual.");
    }

    // Validate price
    if (data.mainService === "move") {
      const tempService = {
        weightKG: Number(data.weightKG),
        loadFloorNo: data.loadFloorNo,
        unloadFloorNo: data.unloadFloorNo,
        distance: Number(data.distance)
      };
      const { minimumBed } = await VariableCount.calculateBedCosts(tempService);
      if (data.price < minimumBed) {
        throw new ApiError(400, 'Price too low for move service');
      }
    } else if (data.mainService === "sell") {
      // if (data.price < data.minPrice) {
      //   throw new ApiError(400, 'Price cannot be less than minimum price');
      // }
    }

    const serviceData = {
      user: userId,
      mainService: data.mainService,
      service: data.service,
      category: data.category,
      scheduleDate: data.scheduleDate,
      scheduleTime: data.scheduleTime,
      numberOfItems: Number(data.numberOfItems),
      weightMTS: data.weightMTS,
      weightKG: Number(data.weightKG),
      description: data.description,
      deadlineDate: data.deadlineDate,
      deadlineTime: data.deadlineTime,
      isLoaderNeeded: data.isLoaderNeeded,
      loadFloorNo: data.loadFloorNo,
      deadline_utc,
      isUnloaderNeeded: data.isUnloaderNeeded,
      unloadFloorNo: data.unloadFloorNo,
      loadingAddress: data.loadingAddress,
      unloadingAddress: data.unloadingAddress,
      startDate: new Date(data.startDate),
      endDate: new Date(data.endDate),
      image: images,
      doYouForWaste: data.doYouForWaste,
      minPrice: data?.minPrice,
      bids: [],
      confirmedPartner: null,
      loadingLocation: {
        coordinates: [Number(data.loadLongitude), Number(data.loadLatitude)],
      },
      unloadingLocation: {
        coordinates: [
          Number(data.unloadLongitude || 0),
          Number(data.unloadLatitude || 0),
        ],
      },
      price: data.price,
      distance: formattedDistance
    };

    const newService = new Services(serviceData);
    return await newService.save();

  } catch (error) {
    throw new ApiError(400, error.message || 'Error while creating post');
  }
};

// Only these can be edited; status, payment, bid and partner fields change through their own flows
const EDITABLE_POST_FIELDS = [
  "service", "category", "scheduleDate", "scheduleTime", "numberOfItems", "weightMTS", "weightKG",
  "description", "deadlineDate", "deadlineTime", "isLoaderNeeded", "loadFloorNo", "isUnloaderNeeded",
  "unloadFloorNo", "loadingAddress", "unloadingAddress", "startDate", "endDate", "doYouForWaste",
  "minPrice", "price", "distance",
];

const updatePostDB = async (req) => {
  const { serviceId } = req.params;
  try {
    const { image } = req.files || {};
    const updateData = Object.fromEntries(
      EDITABLE_POST_FIELDS.filter((field) => req.body[field] !== undefined)
        .map((field) => [field, req.body[field]])
    );
    const existingService = await Services.findById(serviceId);
    if (!existingService) {
      throw new ApiError(404, "Service not found");
    }
    const updatedServiceData = {
      ...updateData,
      image: image ? image.map((img) => img.path) : existingService.image,
    };

    const result = await Services.findByIdAndUpdate(
      serviceId,
      updatedServiceData
    );

    return result;
  } catch (error) {
    throw new ApiError(400, error.message);
  }
};

const getDetails = async (req) => {
  const { serviceId } = req.params;
  const { role } = req.user;

  const variable = await Variable.findOne();
  const surcharge = Number(variable?.surcharge || 0);

  const result = await Services.findById(serviceId)
    .populate({
      path: "category",
      select: "_id category category_spain",
    })
    .populate({
      path: "user",
      select: "name profile_image email",
    })
    .populate({
      path: "bids",
      populate: [
        {
          path: "partner",
          model: "Partner",
          select: "_id profile_image rating name",
        },
      ],
    })
    .populate("confirmedPartner")
    .lean();

  if (!result) {
    throw new ApiError(404, "Service not found");
  }

  // claimStatus straight from the claims, so old services without the field are correct too
  const serviceClaims = await FileClaim.find({ serviceId: result._id })
    .sort({ createdAt: -1 })
    .select("status")
    .lean();
  Object.assign(result, deriveClaimStatus(serviceClaims));

  // USER sees the final price (same rule as Offers, order-details and Stripe)
  if (role === ENUM_USER_ROLE.USER && Array.isArray(result.bids)) {
    result.bids = await Promise.all(
      result.bids.map(async (bid) => ({
        ...bid,
        price: await getUserFacingPrice(result, bid.price),
      }))
    );
  }
  const pisoVariable = await VariableCount.getPisoVariable();

  return { result, piso: pisoVariable };
};

const getUserPostHistory = async (req) => {
  const { userId } = req.user;
  const query = req.query;

  const dataQuery = new QueryBuilder(Services.find({ user: userId })
    .populate({
      path: "category",
      select: "_id category category_spain",
    })
    , query)
    .search([])
    .filter()
    .sort()
    .paginate()
    .fields();

  const result = await dataQuery.modelQuery;
  const meta = await dataQuery.countTotal();

  const pisoVariable = await VariableCount.getPisoVariable();

  return { piso: pisoVariable, result, meta };
};

const deletePostDB = async (req) => {
  const { serviceId } = req.params;
  // console.log('=====', serviceId)
  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(404, "Service not found");
  }
  // Once paid, the job is tied to a payment, payout and possible claim: only an admin may remove it
  const isAdmin = [ENUM_USER_ROLE.ADMIN, ENUM_USER_ROLE.SUPER_ADMIN].includes(req.user.role);
  const result = await Services.findOneAndDelete({
    _id: serviceId,
    ...(isAdmin ? {} : { paymentStatus: { $ne: "paid" } }),
  });
  if (!result) {
    throw new ApiError(httpStatus.CONFLICT, "A paid service cannot be deleted. Please contact support.");
  }
  return result._id;
};

const conformPartner = async (req) => {
  const { serviceId, partnerId, bidId } = req.query;

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(404, "Service not found");
  }

  const partner = await Partner.findOne({ _id: partnerId });

  if (!partner) {
    throw new ApiError(
      404,
      "Partner account is Deactivated, please find another partner."
    );
  }

  const bidDetails = await Bids.findOne({
    service: serviceId,
    partner: partnerId,
  });

  if (!bidDetails) {
    throw new ApiError(404, "Bid not found for this service and partner.");
  }

  const result = await Services.findByIdAndUpdate(
    serviceId,
    {
      confirmedPartner: partnerId,
      status: ENUM_SERVICE_STATUS.ACCEPTED,
      winBid: bidDetails.price,
      confirmedAt: new Date(),
    },
    { new: true }
  );

  const bulkOps = [
    {
      updateMany: {
        filter: { service: serviceId },
        update: { $set: { status: "Outbid" } },
      },
    },
    {
      updateOne: {
        filter: { service: serviceId, partner: partnerId },
        update: { $set: { status: "Win" } },
      },
    },
  ];

  await Bids.bulkWrite(bulkOps);

  const mainServiceTypes = result.mainService === "sell" ? "service_payment" : "service";

  await NotificationService.sendNotification({
    title: {
      eng: "You’ve Won the Bid!",
      span: "¡Has Ganado la Oferta!"
    },
    message: {
      eng: "Congratulations! Your bid for service has been accepted.",
      span: "¡Felicidades! Tu oferta por el servicio ha sido aceptada."
    },
    user: partnerId,
    userType: 'Partner',
    types: mainServiceTypes,
    getId: serviceId,
  });

  return {
    service: result,
  };
};

const getServicePostUser = async (req) => {
  const { userId } = req.user;
  const { serviceType, status } = req.query;

  if (!serviceType || !status) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Missing service type or status"
    );
  }

  let type;
  if (serviceType === "sell") {
    type = [
      ENUM_SERVICE_TYPE.SECOND_HAND_ITEMS,
      ENUM_SERVICE_TYPE.RECYCLABLE_MATERIALS,
    ];
  } else {
    type = [ENUM_SERVICE_TYPE.GOODS, ENUM_SERVICE_TYPE.WASTE];
  }

  const result = await Services.find({
    service: { $in: type },
    status: status,
    user: userId,
  });

  return result;
};

const rescheduledPostUser = async (req) => {
  const { userId } = req.user;
  const { serviceId } = req.params;
  const { rescheduledReason, rescheduledTime, rescheduledDate, rescheduledDateTime } = req.body;

  if (!rescheduledDate || !rescheduledTime || !rescheduledDateTime) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Rescheduled Time and Date are required!"
    );
  }

  // console.log("rescheduledDateTime", rescheduledDateTime)

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found!");
  }

  const result = await Services.findOneAndUpdate(
    { _id: serviceId },
    {
      rescheduledReason,
      rescheduledTime,
      rescheduledDate,
      rescheduledDateTime,
      rescheduledStatus: "pending",
      status: ENUM_SERVICE_STATUS.RESCHEDULED,
    },
    { new: true }
  );

  /* =========================
   🔔 Notify Partner
   ========================= */
  await NotificationService.sendNotification({
    title: {
      eng: "Service Reschedule Request",
      span: "Solicitud de Reprogramación del Servicio",
    },
    message: {
      eng: "The customer requested a new date and time. Please review and respond.",
      span: "El cliente solicitó una nueva fecha y hora. Por favor revise y responda.",
    },
    user: service?.confirmedPartner,
    userType: "Partner",
    types: "reschedule",
    getId: serviceId
  });

  return result;
};

// =PARTNER=================================
const searchNearby = async (req) => {
  const { longitude, latitude, service } = req.query;
  const { userId } = req.user;

  if (!longitude || !latitude) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Missing longitude or latitude");
  }

  // console.log("search nearby with longitude and latitude", longitude, latitude)

  const lng = Number(longitude);
  const lat = Number(latitude);

  if (isNaN(lng) || isNaN(lat)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid longitude or latitude");
  }
  // console.log("===", longitude, latitude)
  const { coverageRadius } = await Variable.findOne({});


  console.log("=====", service, "|||", longitude, "|||", latitude)

  const nearbyServices = await Services.aggregate([
    {
      $geoNear: {
        near: {
          type: "Point",
          coordinates: [lng, lat],
        },
        distanceField: "distance",
        spherical: true,
        maxDistance: coverageRadius ? Number(coverageRadius * 1000) : 10000 * 1000,
        query: {
          status: ENUM_SERVICE_STATUS.PENDING,
          ...(service && { service: { $regex: service, $options: "i" } }),
        },
      },
    },
    {
      $project: {
        distance: 1,
        numberOfItems: 1,
        mainService: 1,
        service: 1,
        category: 1,
        image: 1,
        createdAt: 1,
        scheduleDate: 1,
        scheduleTime: 1,
        deadlineDate: 1,
        deadlineTime: 1,
        deadline_utc: 1,
        loadingLocation: 1,
        unloadingLocation: 1,
        loadingAddress: 1,
        unloadingAddress: 1,
        price: 1,
        minPrice: 1,
        weightKG: 1,
        description: 1,
        status: 1,
        startDate: 1,
        endDate: 1,
        isLoaderNeeded: 1,
        isUnloaderNeeded: 1,
        user: 1,
      },
    },
  ]);

  const populatedServices = await Services.populate(nearbyServices, { path: 'category' });

  // Filter out expired services for Partners
  let filteredServices = populatedServices;
  if (req.user.role === ENUM_USER_ROLE.PARTNER) {
    const now = req.query.current_date ? new Date(req.query.current_date) : new Date();
    filteredServices = populatedServices.filter(service => {
      const deadline = service.deadline_utc ? new Date(service.deadline_utc) : parseDateTime(service.deadlineDate, service.deadlineTime);
      service.deadline = deadline;
      return deadline ? deadline > now : true;
    });
  }

  return {
    count: filteredServices.length,
    populatedServices: filteredServices,
  };
};

const rescheduledAction = async (req) => {
  const { serviceId, rescheduledStatus } = req.query;

  if (!serviceId || !rescheduledStatus) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "serviceId and rescheduledStatus are required in the query!"
    );
  }

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found!");
  }

  // Validate rescheduledStatus
  if (!["accepted", "decline"].includes(rescheduledStatus)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Invalid rescheduledStatus value!"
    );
  }

  // Define the update object
  const updateFields = { rescheduledStatus };

  if (rescheduledStatus === "accepted") {
    updateFields.status = ENUM_SERVICE_STATUS.ACCEPTED;
    updateFields.rescheduledStatus = ENUM_SERVICE_STATUS.ACCEPTED;
    updateFields.scheduleTime = service.rescheduledTime;
    updateFields.scheduleDate = service.rescheduledDate;
    updateFields.startDate = service.rescheduledDateTime;
  } else if (rescheduledStatus === "decline") {
    updateFields.rescheduledStatus = ENUM_SERVICE_STATUS.DECLINED;
    updateFields.status = ENUM_SERVICE_STATUS.ACCEPTED;
  }

  await NotificationService.sendNotification({
    title: {
      eng: rescheduledStatus === "accepted" ? "Reschedule Request Accepted" : "Reschedule Request Declined",
      span: rescheduledStatus === "accepted" ? "Solicitud de Reprogramación Aceptada" : "Solicitud de Reprogramación Rechazada"
    },
    message: {
      eng: `The reschedule request for service has been ${rescheduledStatus}.`,
      span: `La solicitud de reprogramación para el servicio ha sido ${rescheduledStatus === "accepted" ? "aceptada" : "rechazada"}.`,
    },
    user: service?.user
    ,
    userType: "User",
    types: "reschedule",
    getId: serviceId,
  });

  const result = await Services.findOneAndUpdate(
    { _id: serviceId },
    updateFields,
    { new: true }
  );

  return result;
};

const getUserServicesWithinOneHour = async (req) => {
  const { userId, role } = req.user;
  const dateNow = new Date(req.query?.current_date);
  const oneHourLater = new Date(dateNow.getTime() + 60 * 60 * 1000);

  const query = {
    status: { $in: ["accepted", "pick-up", "in-progress"] },
    paymentStatus: "paid",
    // services with any claim (open or resolved) live in the Claims tab
    claimStatus: NO_CLAIM_FILTER,
    startDate: {
      $lte: oneHourLater,
    }
    // ,
    // endDate: {
    //   $gt: dateNow,
    // },
  };

  if (role === ENUM_USER_ROLE.USER) {
    query.user = userId;
  } else if (role === ENUM_USER_ROLE.PARTNER) {
    query.confirmedPartner = userId;
  }
  console.log("servicesResult", dateNow, "|||", oneHourLater)
  const [servicesResult, surcharge] = await Promise.all([
    Services.find(query)
      .sort({ createdAt: -1 })
      .select("-image -description -goodsLoadedImages -deliveredImages -transactionId -rescheduledReason ")
      .populate({
        path: "confirmedPartner",
        select: "name email profile_image phone_number rating",
      })
      .populate({
        path: "user",
        select: "name email profile_image phone_number rating",
      })
      .populate({
        path: "category",
        select: "_id category category_spain",
      })
      .lean(),
    role === ENUM_USER_ROLE.USER ? getSurcharge() : Promise.resolve(0),
  ]);

  // Every item carries claimStatus ("none" when there is no claim)
  await fillMissingClaimStatus(servicesResult);

  if (role === ENUM_USER_ROLE.USER) {
    return Promise.all(
      servicesResult.map(async (data) => ({
        ...data,
        winBid: await getUserFacingPrice(data, data.winBid),
      }))
    );
  }
  console.log("servicesResult", servicesResult.length)
  return servicesResult;
};

const filterUserByHistory = async (req) => {
  const { categories, serviceType, serviceStatus } = req.query;
  const { userId, role } = req.user;
  let service;

  const variable = await Variable.findOne();
  const surcharge = Number(variable?.surcharge || 0);

  if (serviceType === "move") {
    service = ["Goods", "Waste"];
  } else if (serviceType === "sell") {
    service = ["Second-hand items", "Recyclable materials"];
  } else {
    service = ["Second-hand items", "Recyclable materials", "Goods", "Waste"]
  }

  const query = req.query;

  const serviceFilter = {
    user: userId,
    service,
  };
  if (serviceStatus === "claims" || serviceStatus === "disputed") {
    // every service that has a claim, open or resolved
    serviceFilter.claimStatus = { $nin: ["none", null] };
  } else {
    serviceFilter.status = serviceStatus;
    if (["in-progress", "accepted", "pick-up"].includes(serviceStatus)) {
      // services with any claim (open or resolved) live in the Claims tab
      serviceFilter.claimStatus = NO_CLAIM_FILTER;
    }
  }

  const filtered = new QueryBuilder(
    Services.find(serviceFilter)
      .populate({
        path: "user",
        select: "profile_image name email",
      })
      .populate({
        path: "confirmedPartner",
        select: "profile_image name email",
      })
      .populate({
        path: "category",
        select: "_id category category_spain",
      }),
    query
  )
    .sort()
    .paginate();

  if (serviceStatus === "completed") {
    filtered
  }
  // filtered.modelQuery = filtered.modelQuery.populate({    

  let result = await filtered.modelQuery;
  const meta = await filtered.countTotal();

  // console.log('result', result)

  if (role === ENUM_USER_ROLE.USER && serviceType === "move" && serviceStatus === "accepted") {
    result = await Promise.all(
      result.map(async (data) => {
        const categoryId = Array.isArray(data.category)
          ? data.category[0]?._id
          : data.category?._id;
        const markup = data.winBid
          ? await calculateCategoryMarkup(categoryId, data.winBid)
          : 0;
        return {
          ...data._doc,
          winBid: data.winBid ? Number(data.winBid) + markup : null,
        };
      })
    );
  }

  if (role === ENUM_USER_ROLE.USER && serviceType === "sell" && serviceStatus === "accepted") {
    result = await Promise.all(
      result.map(async (data) => {
        const categoryId = Array.isArray(data.category)
          ? data.category[0]?._id
          : data.category?._id;
        const markup = data.winBid
          ? await calculateCategoryMarkup(categoryId, data.winBid)
          : 0;
        return {
          ...data._doc,
          winBid: data.winBid ? Number(data.winBid) - markup : null,
        };
      })
    );
  }
  const pisoVariable = await VariableCount.getPisoVariable();
  return { result, meta, piso: pisoVariable };
};

// Status===========================
const updateServicesStatusPartner = async (req) => {
  const { serviceId, status } = req.query;
  if (!serviceId || !status) {
    throw new ApiError(
      httpStatus.BAD_REQUEST, "Service ID and status are required in the query parameters.");
  }

  const service = await Services.findById(serviceId);
  console.log("service======", service.user_status, status)

  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service with the given ID not found.");
  }

  if (!Object.values(ENUM_SERVICE_STATUS).includes(status)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid status provided.");
  }

  if (status === "arrived" && service.status !== "accepted") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "User must confirm the pending request before the partner can arrive."
    );
  }

  if (status === "goods_loaded" && service.user_status !== "confirm_arrived") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "User must confirm the partner has arrived before goods can be loaded."
    );
  }

  if (status === "arrived_destination" && service.user_status !== "confirm_goods_loaded") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Goods must be loaded and the trip must be started before arriving at the destination."
    );
  }

  if (status === "downloaded" && service.user_status !== "confirm_arrived_destination") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "You must arrive at the destination before downloading the goods."
    );
  }

  if (status === "delivered" && service.user_status !== "confirm_downloaded") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "User must confirm the partner has reached the destination before marking as delivered."
    );
  }

  // arrived
  // goods_loaded
  // downloaded
  // delivery

  let service_status = service.status;
  if (status === "start-trip") {
    service_status = "in-progress";
  }

  const result = await Services.findOneAndUpdate(
    { _id: serviceId },
    { partner_status: status, status: service_status },
    { new: true }
  );

  await NotificationService.sendNotification({
    title: {
      eng: "Service Status Updated",
      span: "Estado del Servicio Actualizado"
    },
    message: {
      eng: `The service status has been updated to "${statusLabel(status, "eng")}".`,
      span: `El estado del servicio ha sido actualizado a "${statusLabel(status, "span")}".`
    },

    user: service.user,
    userType: "User",
    types: "ongoing",
    getId: serviceId,
  });

  console.log("serviceId, status, userType00", serviceId, status, "partner")

  await sendUpdateStatus(serviceId, status, "user");

  return result;
};

const updateServicesStatusUser = async (req) => {
  const { serviceId, status } = req.query;

  if (!serviceId || !status) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Service ID and status are required in the query parameters.");
  }

  const service = await Services.findById(serviceId);

  console.log("service======", service.partner_status, status)

  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found.");
  }

  if (service.paymentStatus !== "paid") {
    throw new ApiError(httpStatus.BAD_REQUEST, "Payment must be completed before you can update the status.");
  }

  if (!Object.values(ENUM_SERVICE_STATUS).includes(status)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid status provided.");
  }

  try {
    const transaction = await Transaction.findOne({ serviceId, active: true });
    if (!transaction || transaction.paymentStatus !== "Completed") {
      throw new ApiError(httpStatus.BAD_REQUEST, "Payment is not completed.");
    }

    const receivedUser =
      transaction.receiveUserType === "Partner"
        ? await Partner.findById(transaction.receiveUser)
        : await User.findById(transaction.receiveUser);

    if (!receivedUser) {
      throw new ApiError(httpStatus.NOT_FOUND, "Recipient user not found for the transaction.");
    }

    if (status === "confirm_arrived" && service.partner_status !== "arrived") {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Partner must mark status as 'arrived' before the user can confirm arrival."
      );
    }

    if (status === "confirm_goods_loaded" && service.partner_status !== "goods_loaded") {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Partner must mark goods as loaded before the user can confirm it."
      );
    }

    if (status === "confirm_arrived_destination" && service.partner_status !== "arrived_destination") {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Partner must mark status as 'arrived destination' before the user can confirm arrival at the destination."
      );
    }

    if (status === "confirm_downloaded" && service.partner_status !== "downloaded") {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Partner must mark status as 'downloaded' before the user can confirm arrival at the destination."
      );
    }

    if (status === "delivery-confirmed" && service.partner_status !== "delivered") {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Partner must mark status as 'delivered' before the user can confirm delivery."
      );
    }

    // A settled transaction (already paid out, or closed by a claim decision such
    // as a full refund) must never be paid again
    if (
      status === "delivery-confirmed" &&
      !transaction.isFinish &&
      Number(transaction.partnerAmount) > 0
    ) {
      // Hold payout while a claim on this service is still open
      const hasOpenClaim =
        ["pending", "in-progress"].includes(service.claimStatus) ||
        (await FileClaim.exists({
          serviceId: service._id,
          status: { $in: ["pending", "in-progress"] },
        }));
      if (hasOpenClaim) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          "Payout is on hold because a claim is open for this service."
        );
      }
      const amount = Number(transaction.partnerAmount);

      const bankAccount = await StripeAccount.findOne({ user: transaction.receiveUser });

      if (!bankAccount || !bankAccount?.stripeAccountId || !bankAccount?.externalAccountId) {
        throw new ApiError(400, "Invalid bank account data provided!");
      }

      try {
        const stripeAccount = await stripe.accounts.retrieve(bankAccount?.stripeAccountId);

        if (!stripeAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

        if (!stripeAccount.capabilities?.transfers || stripeAccount.capabilities.transfers !== "active") {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Unverified");
        }

        const externalAccount = stripeAccount.external_accounts?.data?.find(
          (account) => account.id === bankAccount.externalAccountId
        );

        if (!externalAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

      } catch (error) {

        throw new ApiError(httpStatus.BAD_REQUEST, `Error validating bank account: ${error.message}`);
      }

      // Convert USD to MXN for the payout
      const { recovered: debtRecovered, payable: payoutAmount } = payoutAfterDebt(receivedUser, amount);
      await sendPayout({
        amountUsd: payoutAmount,
        destination: bankAccount?.stripeAccountId,
        transactionId: transaction._id,
      });
      const firstTime = await finishPayout({ transaction, receivedUser, amount, recovered: debtRecovered });

      if (firstTime) await NotificationService.sendNotification({
        title: {
          eng: "Payment Received",
          span: "Pago Recibido"
        },
        message: {
          eng: `You’ve received a payment. Funds have been transferred to your bank account ending in ${bankAccount?.stripeAccountId.slice(-4)}.`,
          span: `Has recibido un pago. Los fondos han sido transferidos a tu cuenta bancaria que termina en ${bankAccount?.stripeAccountId.slice(-4)}.`
        },
        user: receivedUser._id,
        userType: transaction.receiveUserType,
        types: "complete-status",
        getId: serviceId,
      });
    }

    let serviceStatus = service.status;
    if (status === "goods_loaded") {
      serviceStatus = "pick-up";
    } else if (status === "delivery-confirmed") {
      serviceStatus = "completed";
    }
    // confirm_arrived
    // confirm_goods_loaded
    // confirm_downloaded
    // delivery-confirmed

    const updatedService = await Services.findByIdAndUpdate(
      serviceId,
      { user_status: status, status: serviceStatus },
      { new: true }
    );

    await NotificationService.sendNotification({
      title: {
        eng: "Service Status Updated",
        span: "Estado del Servicio Actualizado"
      },
      message: {
        eng: `The service status has been updated to "${statusLabel(status, "eng")}".`,
        span: `El estado del servicio ha sido actualizado a "${statusLabel(status, "span")}".`
      },
      user: service.confirmedPartner,
      userType: "Partner",
      types: serviceStatus === "completed" ? "complete-status" : "ongoing",
      getId: serviceId,
    });

    await sendUpdateStatus(serviceId, status, "partner");

    return updatedService;
  } catch (error) {
    console.log(error)
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Error updating service status: ${error.message}`);
  }
};

//---------------
const updateSellServicesStatusUser = async (req) => {
  const { serviceId, status } = req.query;

  if (!serviceId || !status) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Service ID and status are required in the query parameters.");
  }

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found.");
  }

  if (service.paymentStatus !== "paid") {
    throw new ApiError(httpStatus.BAD_REQUEST, "Payment must be completed before you can update the status.");
  }

  if (!Object.values(ENUM_SERVICE_STATUS).includes(status)) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Invalid status provided.");
  }

  if (status === "confirm-arrived" && service.partner_status !== "arrived") {
    throw new ApiError(httpStatus.BAD_REQUEST, "Partner must mark arrival before confirming arrival.");
  }

  if (status === "delivered" && (service.user_status !== "confirm-arrived" || service.partner_status !== "arrived")) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Partner must arrive and user must confirm arrival before delivery.");
  }

  const transaction = await Transaction.findOne({ serviceId, active: true });
  if (!transaction || transaction.paymentStatus !== "Completed") {
    throw new ApiError(httpStatus.BAD_REQUEST, "Payment is not completed.");
  }

  try {
    const receivedUser =
      transaction.receiveUserType === "Partner"
        ? await Partner.findById(transaction.receiveUser)
        : await User.findById(transaction.receiveUser);

    if (!receivedUser) {
      throw new ApiError(httpStatus.NOT_FOUND, "Recipient user not found for the transaction.");
    }

    const updatedService = await Services.findByIdAndUpdate(
      serviceId,
      { user_status: status },
      { new: true }
    );

    await NotificationService.sendNotification({
      title: {
        eng: "Service Status Updated",
        span: "Estado del Servicio Actualizado"
      },
      message: {
        eng: `The service status has been updated to "${statusLabel(status, "eng")}".`,
        span: `El estado del servicio ha sido actualizado a "${statusLabel(status, "span")}".`
      },
      user: service.confirmedPartner,
      userType: "Partner",
      types: "service",
      getId: serviceId,
    });

    await sendUpdateStatus(serviceId, status, "partner");

    return updatedService;
  } catch (error) {
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Error updating service status: ${error.message}`);
  }
};

const updateSellServicesStatusPartner = async (req) => {
  const { serviceId, status } = req.query;

  if (!serviceId || !status) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Service ID and status are required.");
  }

  const service = await Services.findById(serviceId);
  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, `Service with ID "${serviceId}" not found.`);
  }

  if (!Object.values(ENUM_SERVICE_STATUS).includes(status)) {
    throw new ApiError(httpStatus.BAD_REQUEST, `Invalid status "${status}" provided.`);
  }

  const STATUS_TRANSITIONS = {
    arrived: ["accepted"],
    "delivery-confirmed": ["delivered"],
  };

  if (STATUS_TRANSITIONS[status] && !STATUS_TRANSITIONS[status].includes(service.status)) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      `Cannot set status to "${status}" from "${service.status}".`
    );
  }

  const transaction = await Transaction.findOne(
    { serviceId, active: true },
    "paymentStatus receiveUserType receiveUser amount partnerAmount isFinish"
  );

  if (!transaction || transaction.paymentStatus !== "Completed") {
    throw new ApiError(httpStatus.BAD_REQUEST, "Payment is not completed.");
  }

  const receivedUser = await (transaction.receiveUserType === "Partner"
    ? Partner
    : User
  ).findById(transaction.receiveUser);

  if (!receivedUser) {
    throw new ApiError(httpStatus.NOT_FOUND, "Recipient user not found for the transaction.");
  }

  try {
    // A settled transaction (already paid out, or closed by a claim decision such
    // as a full refund) must never be paid again
    if (
      status === "delivery-confirmed" &&
      !transaction.isFinish &&
      Number(transaction.partnerAmount) > 0
    ) {
      // Hold payout while a claim on this service is still open
      const hasOpenClaim =
        ["pending", "in-progress"].includes(service.claimStatus) ||
        (await FileClaim.exists({
          serviceId: service._id,
          status: { $in: ["pending", "in-progress"] },
        }));
      if (hasOpenClaim) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          "Payout is on hold because a claim is open for this service."
        );
      }
      const amount = Number(transaction.partnerAmount);

      const bankAccount = await StripeAccount.findOne({ user: transaction.receiveUser });

      if (!bankAccount || !bankAccount?.stripeAccountId || !bankAccount?.externalAccountId) {
        throw new ApiError(400, "Invalid bank account data provided!");
      }

      try {
        const stripeAccount = await stripe.accounts.retrieve(bankAccount?.stripeAccountId);

        if (!stripeAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

        if (!stripeAccount.capabilities?.transfers || stripeAccount.capabilities.transfers !== "active") {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Unverified");
        }

        const externalAccount = stripeAccount.external_accounts?.data?.find(
          (account) => account.id === bankAccount.externalAccountId
        );

        if (!externalAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

      } catch (error) {
        throw new ApiError(httpStatus.BAD_REQUEST, `Error validating bank account: ${error.message}`);
      }

      // Convert USD to MXN for the payout
      const { recovered: debtRecovered, payable: payoutAmount } = payoutAfterDebt(receivedUser, amount);
      await sendPayout({
        amountUsd: payoutAmount,
        destination: bankAccount?.stripeAccountId,
        transactionId: transaction._id,
      });
      const firstTime = await finishPayout({ transaction, receivedUser, amount, recovered: debtRecovered });

      if (firstTime) await NotificationService.sendNotification({
        title: {
          eng: "Payment Received",
          span: "Pago Recibido"
        },
        message: {
          eng: `You’ve received a payment. Funds have been transferred to your bank account ending in ${bankAccount?.stripeAccountId.slice(-4)}.`,
          span: `Has recibido un pago. Los fondos han sido transferidos a tu cuenta bancaria que termina en ${bankAccount?.stripeAccountId.slice(-4)}.`
        },
        user: receivedUser._id,
        userType: transaction.receiveUserType,
        types: "complete-status",
        getId: serviceId,
      });
    }

    const updatedServiceStatus =
      status === "arrived" ? "in-progress" :
        status === "delivery-confirmed" ? "completed" :
          service.status;

    const result = await Services.findOneAndUpdate(
      { _id: serviceId },
      { partner_status: status, status: updatedServiceStatus },
      { new: true }
    );

    await NotificationService.sendNotification({
      title: {
        eng: "Service Status Updated",
        span: "Estado del Servicio Actualizado"
      },
      message: {
        eng: `The service status has been updated to "${statusLabel(status, "eng")}".`,
        span: `El estado del servicio ha sido actualizado a "${statusLabel(status, "span")}".`
      },
      user: service.user,
      userType: "User",
      types: "service",
      getId: serviceId,
    });

    await sendUpdateStatus(serviceId, status, "user");

    return result;
  } catch (error) {
    console.error("Error updating service status:", error);
    throw error;
  }
};

const uploadStatusImage = async (req) => {
  const { serviceId, status } = req.body;

  // console.log("===serviceId,status", serviceId, status)

  if (status !== "goods_loaded" && status !== "delivered") {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "Invalid status. Only 'goods_loaded' and 'delivered' are allowed."
    );
  }

  if (!serviceId || !status) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      "serviceId and status are required"
    );
  }

  const service = await Services.findById(serviceId);

  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found");
  }

  if (
    !service.confirmedPartner ||
    String(service.confirmedPartner) !== String(req.user?.userId)
  ) {
    throw new ApiError(
      httpStatus.FORBIDDEN,
      "Only the assigned partner can update this service",
    );
  }

  // =============================
  // GOODS LOADED
  // =============================
  if (status === "goods_loaded") {
    if (!req.files?.goodsLoadedImages) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Goods loaded images are required"
      );
    }

    service.goodsLoadedImages = req.files.goodsLoadedImages.map(
      (file) => file.path
    );
    service.partner_status = "goods_loaded";
  }

  // =============================
  // DELIVERED
  // =============================
  if (status === "delivered") {
    if (!req.files?.deliveredImages) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        "Delivered images are required"
      );
    }

    service.deliveredImages = req.files.deliveredImages.map(
      (file) => file.path
    );

    console.log("service.unloadingAddress=================================", status, service.unloadingAddress)
    if (!service.unloadingAddress) {
      console.log('==========IN===========')
      service.partner_status = "delivered";
      await service.save();
      try {
        await updateServicesStatus("delivery-confirmed", serviceId);
      } catch (payoutError) {
        // Payout held (e.g. open claim) must not fail the delivery upload itself
        console.warn("Delivery payout not released:", payoutError.message);
      }
      console.log('==========DONE===========')
      return;
    }
    console.log('=====Log4 no')

    service.partner_status = "delivered";
  }

  await service.save();

  await sendUpdateStatus(serviceId, status, "partner");

  return service;
};

const updateServicesStatus = async (status, serviceId) => {

  if (!serviceId || !status) {
    throw new ApiError(httpStatus.BAD_REQUEST, "Service ID and status are required in the query parameters.");
  }

  const service = await Services.findById(serviceId);

  if (!service) {
    throw new ApiError(httpStatus.NOT_FOUND, "Service not found.");
  }

  try {
    const transaction = await Transaction.findOne({ serviceId, active: true });
    if (!transaction || transaction.paymentStatus !== "Completed") {
      throw new ApiError(httpStatus.BAD_REQUEST, "Payment is not completed.");
    }

    const receivedUser =
      transaction.receiveUserType === "Partner"
        ? await Partner.findById(transaction.receiveUser)
        : await User.findById(transaction.receiveUser);

    if (!receivedUser) {
      throw new ApiError(httpStatus.NOT_FOUND, "Recipient user not found for the transaction.");
    }

    // A settled transaction (already paid out, or closed by a claim decision such
    // as a full refund) must never be paid again
    if (
      status === "delivery-confirmed" &&
      !transaction.isFinish &&
      Number(transaction.partnerAmount) > 0
    ) {
      // Hold payout while a claim on this service is still open
      const hasOpenClaim =
        ["pending", "in-progress"].includes(service.claimStatus) ||
        (await FileClaim.exists({
          serviceId: service._id,
          status: { $in: ["pending", "in-progress"] },
        }));
      if (hasOpenClaim) {
        throw new ApiError(
          httpStatus.BAD_REQUEST,
          "Payout is on hold because a claim is open for this service."
        );
      }
      const amount = Number(transaction.partnerAmount);

      const bankAccount = await StripeAccount.findOne({ user: transaction.receiveUser });

      if (!bankAccount || !bankAccount?.stripeAccountId || !bankAccount?.externalAccountId) {
        throw new ApiError(400, "Invalid bank account data provided!");
      }

      try {
        const stripeAccount = await stripe.accounts.retrieve(bankAccount?.stripeAccountId);

        if (!stripeAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

        if (!stripeAccount.capabilities?.transfers || stripeAccount.capabilities.transfers !== "active") {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Unverified");
        }

        const externalAccount = stripeAccount.external_accounts?.data?.find(
          (account) => account.id === bankAccount.externalAccountId
        );

        if (!externalAccount) {
          throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
        }

      } catch (error) {

        throw new ApiError(httpStatus.BAD_REQUEST, `Error validating bank account: ${error.message}`);
      }

      // Convert USD to MXN for the payout
      const { recovered: debtRecovered, payable: payoutAmount } = payoutAfterDebt(receivedUser, amount);
      await sendPayout({
        amountUsd: payoutAmount,
        destination: bankAccount?.stripeAccountId,
        transactionId: transaction._id,
      });
      const firstTime = await finishPayout({ transaction, receivedUser, amount, recovered: debtRecovered });

      if (firstTime) await NotificationService.sendNotification({
        title: {
          eng: "Payment Received",
          span: "Pago Recibido"
        },
        message: {
          eng: `You’ve received a payment. Funds have been transferred to your bank account ending in ${bankAccount?.stripeAccountId.slice(-4)}.`,
          span: `Has recibido un pago. Los fondos han sido transferidos a tu cuenta bancaria que termina en ${bankAccount?.stripeAccountId.slice(-4)}.`
        },
        user: receivedUser._id,
        userType: transaction.receiveUserType,
        types: "complete-status",
        getId: serviceId,
      });
    }

    let serviceStatus = "completed";
    // confirm_arrived
    // confirm_goods_loaded
    // confirm_downloaded
    // delivery-confirmed

    const updatedService = await Services.findByIdAndUpdate(
      serviceId,
      { user_status: status, status: serviceStatus, partner_status: "delivered" },
      { new: true }
    );

    console.log("=======Log3", updatedService)

    await NotificationService.sendNotification({
      title: {
        eng: "Service Status Updated",
        span: "Estado del Servicio Actualizado"
      },
      message: {
        eng: `The service status has been updated to "${statusLabel(status, "eng")}".`,
        span: `El estado del servicio ha sido actualizado a "${statusLabel(status, "span")}".`
      },
      user: service.user,
      userType: "User",
      types: "complete-status",
      getId: serviceId,
    });

    await sendUpdateStatus(serviceId, status, "partner");
    await sendUpdateStatus(serviceId, status, "user");

    return updatedService;
  } catch (error) {
    console.log(error)
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Error updating service status: ${error.message}`);
  }
};
// Status===========================
const sendUpdateStatus = (serviceId, status, userType) => {
  console.log("1")
  if (global.io) {
    console.log("2 Emitting socket event for service status update");
    const socketIo = global.io;
    socketIo.emit(`${ENUM_SOCKET_EVENT.UPDATE_LOCATIONS_STATUS}/${serviceId}`, {
      serviceId,
      status,
      userType
    });
    console.log("3", `${ENUM_SOCKET_EVENT.UPDATE_LOCATIONS_STATUS}/${serviceId}`);
  } else {
    console.error('Socket.IO is not initialized');
  }
};

// Claim deductions taken after a payout was already sent are recovered from the
// receiver's next payouts (wallet already shows the net entitlement; only the
// money sent to the bank is reduced).
const payoutAfterDebt = (receivedUser, amount) => {
  const debt = Math.max(Number(receivedUser?.claimDebt) || 0, 0);
  const recovered = Math.min(debt, amount);
  return { recovered: Math.round(recovered * 100) / 100, payable: Math.round((amount - recovered) * 100) / 100 };
};

// Call once the money is out. Only the first caller closes the payment and credits
// the wallet, so a double tap or a retry never credits twice.
const finishPayout = async ({ transaction, receivedUser, amount, recovered }) => {
  const closed = await Transaction.findOneAndUpdate(
    { _id: transaction._id, isFinish: { $ne: true } },
    { $set: { isFinish: true } },
  );
  if (!closed) return false;
  await receivedUser.constructor.updateOne(
    { _id: receivedUser._id },
    { $inc: { wallet: amount, ...(recovered > 0 && { claimDebt: -recovered }) } },
  );
  return true;
};

// Transfer + bank payout in MXN for an amount in USD. A zero amount sends nothing.
// Safe to repeat for the same transaction: a transfer that went through is remembered
// and not sent again, and simultaneous calls share the same idempotency keys.
const sendPayout = async ({ amountUsd, destination, transactionId }) => {
  if (!(amountUsd > 0)) return null;
  const saved = await Transaction.findById(transactionId).select("payoutTransfer payoutAttempt").lean();
  const attempt = saved?.payoutAttempt || 0;
  const key = (step) => `service-${step}-${transactionId}-${attempt}`;

  const send = async (request) => {
    try {
      return await request();
    } catch (error) {
      // Stripe repeats its first answer for a used key, so after a definite refusal
      // (e.g. not enough balance) the next try needs new keys. Not after a timeout:
      // there the money may have moved.
      if (["StripeInvalidRequestError", "StripeCardError", "StripePermissionError"].includes(error.type)) {
        await Transaction.updateOne({ _id: transactionId }, { $set: { payoutAttempt: attempt + 1 } });
      }
      throw error;
    }
  };

  let transfer = saved?.payoutTransfer?.id ? saved.payoutTransfer : null;
  if (!transfer) {
    const { pesoCost } = await VariableCount.convertDollarToPeso(amountUsd);
    const units = Math.round(pesoCost * 100);
    const created = await send(() =>
      stripe.transfers.create(
        { amount: units, currency: "mxn", destination },
        { idempotencyKey: key("transfer") },
      ),
    );
    transfer = { id: created.id, units };
    await Transaction.updateOne({ _id: transactionId }, { $set: { payoutTransfer: transfer } });
  }

  const payout = await send(() =>
    stripe.payouts.create(
      { amount: transfer.units, currency: "mxn" },
      { stripeAccount: destination, idempotencyKey: key("payout") },
    ),
  );
  return { transfer, payout, units: transfer.units };
};

// Releases a partner/seller payout that was deferred while a claim was open.
// The normal payout runs inside the delivery-confirmation step, but if a claim
// was open at that moment the payout is held and nothing re-runs it later.
// It is due when the partner has delivered OR a claim decision settled the
// payment (transaction.claimSettled), so the remainder is paid as soon as the
// admin resolves the claim, without waiting for the delivery to be confirmed.
// It is a safe no-op unless a payout is genuinely due and no claim is still open.
const releaseHeldPayout = async (serviceId) => {
  const service = await Services.findById(serviceId);
  if (!service) return { released: false, reason: "service-not-found" };

  const transaction = await Transaction.findOne({ serviceId, active: true });
  if (!transaction || transaction.paymentStatus !== "Completed") {
    return { released: false, reason: "no-completed-transaction" };
  }

  // Due once delivered, or once a claim decision settled this payment.
  if (service.partner_status !== "delivered" && !transaction.claimSettled) {
    return { released: false, reason: "not-delivered" };
  }
  // Already paid out.
  if (transaction.isFinish) {
    return { released: false, reason: "already-paid" };
  }

  // Do not release while any claim on this service is still open.
  const hasOpenClaim =
    ["pending", "in-progress"].includes(service.claimStatus) ||
    (await FileClaim.exists({
      serviceId: service._id,
      status: { $in: ["pending", "in-progress"] },
    }));
  if (hasOpenClaim) {
    return { released: false, reason: "claim-still-open" };
  }

  const receivedUser =
    transaction.receiveUserType === "Partner"
      ? await Partner.findById(transaction.receiveUser)
      : await User.findById(transaction.receiveUser);
  if (!receivedUser) {
    return { released: false, reason: "recipient-not-found" };
  }

  // The job itself is finished only when the partner delivered; a claim settlement
  // must not push an unfinished job to "completed".
  const jobFinished = ["delivered", "delivery-confirmed"].includes(service.partner_status);
  const completeService = async () => {
    if (jobFinished && service.status !== "completed") {
      service.status = "completed";
      await service.save();
    }
  };

  const amount = Number(transaction.partnerAmount);

  // Fully consumed by penalties: nothing to send, just close it out.
  if (!(amount > 0)) {
    transaction.isFinish = true;
    await transaction.save();
    await completeService();
    return { released: true, amount: 0, reason: "nothing-to-pay" };
  }

  const { recovered, payable } = payoutAfterDebt(receivedUser, amount);
  let bankAccount = null;

  if (payable > 0) {
    bankAccount = await StripeAccount.findOne({ user: transaction.receiveUser });
    if (!bankAccount?.stripeAccountId || !bankAccount?.externalAccountId) {
      throw new ApiError(400, "Invalid bank account data provided!");
    }

    const stripeAccount = await stripe.accounts.retrieve(bankAccount.stripeAccountId);
    if (!stripeAccount) {
      throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
    }
    if (stripeAccount.capabilities?.transfers !== "active") {
      throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Unverified");
    }
    const externalAccount = stripeAccount.external_accounts?.data?.find(
      (acc) => acc.id === bankAccount.externalAccountId
    );
    if (!externalAccount) {
      throw new ApiError(httpStatus.BAD_REQUEST, "Payment Receive Back Account Not Found.");
    }

    // A release triggered twice (claim decision + account connect) pays once
    await sendPayout({
      amountUsd: payable,
      destination: bankAccount.stripeAccountId,
      transactionId: transaction._id,
    });
  }

  // The wallet shows the net entitlement (debt already reduced it when it was created)
  if (!(await finishPayout({ transaction, receivedUser, amount, recovered }))) {
    return { released: false, reason: "already-paid" };
  }

  await completeService();

  const last4 = bankAccount?.stripeAccountId ? bankAccount.stripeAccountId.slice(-4) : null;
  await NotificationService.sendNotification({
    title: { eng: "Payment Received", span: "Pago Recibido" },
    message: {
      eng: payable > 0
        ? `Your payment has been released after the claim review. ${payable.toFixed(2)} USD was transferred to your bank account ending in ${last4}.${recovered > 0 ? ` ${recovered.toFixed(2)} USD was kept to cover an earlier claim deduction.` : ""}`
        : `Your payment was kept to cover an earlier claim deduction of ${recovered.toFixed(2)} USD.`,
      span: payable > 0
        ? `Tu pago ha sido liberado tras la revisión del reclamo. Se transfirieron ${payable.toFixed(2)} USD a tu cuenta bancaria que termina en ${last4}.${recovered > 0 ? ` Se retuvieron ${recovered.toFixed(2)} USD para cubrir una deducción anterior por reclamo.` : ""}`
        : `Tu pago se retuvo para cubrir una deducción anterior por reclamo de ${recovered.toFixed(2)} USD.`,
    },
    user: receivedUser._id,
    userType: transaction.receiveUserType,
    types: "complete-status",
    getId: String(serviceId),
  });

  return { released: true, amount: payable, recovered };
};

// Payouts held because the receiver had no valid Stripe account are released
// once they connect one. Each call is a safe no-op unless a payout is due.
const releaseHeldPayoutsForUser = async (userId) => {
  const pending = await Transaction.find({
    receiveUser: userId,
    active: true,
    paymentStatus: "Completed",
    isFinish: false,
  }).select("serviceId");
  const results = [];
  for (const tx of pending) {
    try {
      results.push({ serviceId: tx.serviceId, ...(await releaseHeldPayout(tx.serviceId)) });
    } catch (err) {
      results.push({ serviceId: tx.serviceId, released: false, reason: err.message });
    }
  }
  return results;
};

const ServicesService = {
  createPostDB,
  updatePostDB,
  deletePostDB,
  getDetails,
  getUserPostHistory,
  searchNearby,
  conformPartner,
  getServicePostUser,
  getUserServicesWithinOneHour,
  rescheduledPostUser,
  rescheduledAction,
  updateServicesStatusPartner,
  filterUserByHistory,
  updateServicesStatusUser,
  updateSellServicesStatusUser,
  updateSellServicesStatusPartner,
  uploadStatusImage,
  releaseHeldPayout,
  releaseHeldPayoutsForUser,
  updateServicesStatus,
};

module.exports = { ServicesService };


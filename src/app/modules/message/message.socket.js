const { ENUM_SOCKET_EVENT, ENUM_USER_ROLE } = require("../../../utils/enums");
const Admin = require("../admin/admin.model");
const { NotificationService } = require("../notification/notification.service");
const Partner = require("../partner/partner.model");
// const Partner = require("../Partner/Partner.model");
const User = require("../user/user.model");
const Conversation = require("./conversation.model");
const Message = require("./message.model");
const { canAccessServiceChat } = require("./message.access");


// ===== Sensitive info sanitizer helper =====
const sanitizeSensitiveInfo = (text) => {
    // Remove email addresses
    const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
    // Remove phone numbers (various formats: +8801XXXXXXXXX, 01XXXXXXXXX, (123) 456-7890, 123-456-7890, etc.)
    const phoneRegex = /(\+?\d{1,3}[\s\-.]?)?(\(?\d{2,4}\)?[\s\-.]?)(\d{3,4}[\s\-.]?\d{3,6})/g;

    let sanitized = text.replace(emailRegex, '').replace(phoneRegex, '');
    // Clean up extra whitespace left after removal
    sanitized = sanitized.replace(/\s{2,}/g, ' ').trim();
    return sanitized;
};
// ============================================

const WRITER_LABEL = {
    USER: { eng: "User", span: "Usuario" },
    PARTNER: { eng: "Partner", span: "Socio" },
    ADMIN: { eng: "Admin", span: "Administrador" },
};

/**
 * Every message is pushed. The in-app list only gets an entry for a new conversation
 * or a message from an admin, so a long chat does not fill it.
 */
const notifyChatReceiver = async ({ receiver, receiverType, writer, writerRole, isNewConversation, serviceId }) => {
    if (!receiverType) return;

    const fromAdmin = writerRole === ENUM_USER_ROLE.ADMIN;
    const label = WRITER_LABEL[writerRole] || WRITER_LABEL.USER;
    const payload = {
        title: {
            eng: `New Message from ${label.eng}`,
            span: `Nuevo Mensaje de ${label.span}`,
        },
        message: {
            eng: `You have received a new message from ${label.eng}. Please check the conversation.`,
            span: `Has recibido un nuevo mensaje de ${label.span}. Por favor, revisa la conversación.`,
        },
        userType: receiverType,
        getId: writer,
        serviceId,
        types: "new-message",
    };

    if (isNewConversation || fromAdmin) {
        await NotificationService.sendNotification({ ...payload, user: receiver, isAdmin: fromAdmin });
    } else {
        await NotificationService.sendPushOnly({ ...payload, users: [receiver] });
    }
};

const handleMessageData = async (receiverId, role, socket, io, onlineUsers) => {
    // Get one to one - all conversation messages
    socket.on(ENUM_SOCKET_EVENT.MESSAGE_GETALL, async (data) => {
        const { senderId, page } = data;

        if (!senderId) {
            socket.emit('error', {
                message: 'SenderId not found!',
            });
            return;
        }

        if (senderId.toString() === receiverId.toString()) {
            socket.emit('error', {
                message: 'SenderId and ReceiverId are same person!',
            });
            return;
        }

        const conversation = await Conversation.findOne({
            participants: { $all: [senderId, receiverId] },
        }).populate({
            path: 'messages',
            options: {
                sort: { createdAt: -1 },
                skip: (page - 1) * 20,
                limit: 20,
            },
        });

        if (!conversation) {
            return 'Conversation not found';
        }

        if (conversation) {
            await emitMassage(receiverId, conversation, ENUM_SOCKET_EVENT.MESSAGE_GETALL)
        }
    },
    );

    // Create a new chat message and send it to both participants.
    socket.on(ENUM_SOCKET_EVENT.MESSAGE_NEW, async (data) => {
        const { senderId, text, userType } = data;

        if (!senderId || !text) {
            socket.emit('error', {
                message: 'SenderId Or text not found!',
            });
            return;
        }

        // Sanitize: remove phone numbers and emails from message text
        const cleanText = sanitizeSensitiveInfo(text);

        if (!receiverId || !senderId) {
            throw new ApiError(404, 'Sender or Receiver user not found');
        }

        let conversation = await Conversation.findOne({
            participants: { $all: [receiverId, senderId] },
        });

        // =====
        let userRoleType = null;
        let isNewConversation = false;

        const user = await User.findOne({ _id: senderId });
        if (user) {
            userRoleType = "User";
        } else {
            const partner = await Partner.findOne({ _id: senderId });
            if (partner) {
                userRoleType = "Partner";
            } else {
                const admin = await Admin.findOne({ _id: senderId });
                if (admin) {
                    userRoleType = "Admin";
                }
            }
        }
        // =====
        let adminType = false;
        const admin = await Admin.findOne({ _id: receiverId });
        if (admin) {
            adminType = true;
        }
        // =====

        if (!conversation) {
            conversation = await Conversation.create({
                participants: [senderId, receiverId],
            });

            isNewConversation = true;
        }

        const newMessage = new Message({
            senderId,
            receiverId,
            text: cleanText,
            isAdmin: adminType,
            conversationId: conversation._id,
        });

        conversation.messages.push(newMessage._id);
        await Promise.all([conversation.save(), newMessage.save()]);

        await emitMassage(senderId, newMessage, `${ENUM_SOCKET_EVENT.MESSAGE_NEW}/${receiverId}`)
        await emitMassage(receiverId, newMessage, `${ENUM_SOCKET_EVENT.MESSAGE_NEW}/${senderId}`)

        await notifyChatReceiver({
            receiver: senderId,
            receiverType: userRoleType,
            writer: receiverId,
            writerRole: adminType ? ENUM_USER_ROLE.ADMIN : role,
            isNewConversation,
        });

    },
    );

    // Create a new chat message and send it services.
    socket.on(ENUM_SOCKET_EVENT.MESSAGE_NEW_SERVICE, async (data) => {
        const { serviceId, senderId, text, userType } = data;

        if (!senderId || !text || !serviceId) {
            socket.emit('error', {
                message: 'serviceId SenderId Or text not found!',
            });
            return;
        }

        // Sanitize: remove phone numbers and emails from message text
        const cleanText = sanitizeSensitiveInfo(text);

        if (!receiverId || !senderId) {
            throw new ApiError(404, 'Sender or Receiver user not found');
        }

        let conversation = await Conversation.findOne({
            types: "service",
            serviceId: serviceId,
        });

        // receiverId is the writer: only people of this conversation (or an admin) may write in it
        const canWrite = await canAccessServiceChat({ userId: receiverId, role, conversation, serviceId });
        if (!canWrite) {
            socket.emit('error', { message: 'You do not have access to this conversation.' });
            return;
        }

        // =====
        let userRoleType = null;
        let isNewConversation = false;

        const user = await User.findOne({ _id: senderId });
        if (user) {
            userRoleType = "User";
        } else {
            const partner = await Partner.findOne({ _id: senderId });
            if (partner) {
                userRoleType = "Partner";
            } else {
                const admin = await Admin.findOne({ _id: senderId });
                if (admin) {
                    userRoleType = "Admin";
                }
            }
        }
        // =====
        let adminType = false;
        const admin = await Admin.findOne({ _id: receiverId });
        if (admin) {
            adminType = true;
        }
        // =====

        if (!conversation) {
            conversation = await Conversation.create({
                types: "service",
                serviceId: serviceId,
                participants: [senderId, receiverId],
            });

            isNewConversation = true;
        }

        const newMessage = new Message({
            senderId,
            receiverId,
            text: cleanText,
            isAdmin: adminType,
            conversationId: conversation._id,
        });

        conversation.messages.push(newMessage._id);
        await Promise.all([conversation.save(), newMessage.save()]);

        await emitMassage(senderId, newMessage, `${ENUM_SOCKET_EVENT.MESSAGE_NEW_SERVICE}/${serviceId}`)
        await emitMassage(receiverId, newMessage, `${ENUM_SOCKET_EVENT.MESSAGE_NEW_SERVICE}/${serviceId}`)

        await notifyChatReceiver({
            receiver: senderId,
            receiverType: userRoleType,
            writer: receiverId,
            writerRole: adminType ? ENUM_USER_ROLE.ADMIN : role,
            isNewConversation,
            serviceId,
        });

    },
    );
}
const emitMassage = (receiver, data, emit_massage) => {
    if (global.io) {
        const socketIo = global.io;
        socketIo.to(receiver.toString()).emit(emit_massage, data);
    } else {
        console.error('Socket.IO is not initialized');
    }
};

module.exports = {
    handleMessageData,
    //  sendNotification, 
    emitMassage

}

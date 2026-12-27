const express = require('express');
const { ENUM_SOCKET_EVENT, ENUM_USER_ROLE } = require('../utils/enums');
const { handleNotification } = require('../app/modules/notification/notification.service');
const { handlePartnerData } = require('../app/modules/partner/partner.socket');
const { handleMessageData } = require('../app/modules/message/message.socket');
const Admin = require('../app/modules/admin/admin.model');
const { LogAdmin } = require('../app/modules/logs-dashboard/logsdashboard.model');


const { socketAuth, isAdminRole } = require('./socketAuth');

const ADMIN_ROOM = 'admins';
const onlineUsers = new Set();

const socket = async (io) => { 
  console.log('Socket.IO initialized:', io ? 'Yes' : 'No'); 
  const emitActiveAdmins = async () => {
    try { 
      const onlineAdminIds = Array.from(onlineUsers); 
   
      const activeAdmins = await Admin.find({ _id: { $in: onlineAdminIds } });
   
      const today = new Date().toISOString().split('T')[0];
   
      const activeAdminsWithTasks = await Promise.all(
        activeAdmins.map(async (admin) => {
          const todayCompletedTasks = await LogAdmin.countDocuments({
            admin: admin._id, 
            date: today,     
            status: "Success",  
          });
  
          return {
            ...admin.toObject(),  
            todayCompletedTasks,
          };
        })
      );
      
 
      // Admin profiles are for the dashboard only
      io.to(ADMIN_ROOM).emit(ENUM_SOCKET_EVENT.ACTIVE_ADMIN, activeAdminsWithTasks);
    } catch (error) {
      console.error('Error fetching active admins or their completed tasks:', error.message);
    }
  };

  io.use(socketAuth);

  io.on(ENUM_SOCKET_EVENT.CONNECT, async (socket) => {
    const { userId: currentUserId, role } = socket.data.user;

    if (!ENUM_USER_ROLE[role]) {
      console.error('Invalid role provided:', role);
      return;
    } 

    if(currentUserId === undefined){
      console.error('Invalid user ID provided:', currentUserId);
      return;
    }
    
    // A rejected handler would reach "unhandledRejection" and stop the whole server
    const listen = socket.on.bind(socket);
    socket.on = (event, handler) =>
      listen(event, async (...args) => {
        try {
          await handler(...args);
        } catch (error) {
          console.error(`Socket error (${event}):`, error.message);
          socket.emit('error', { message: 'Something went wrong.' });
        }
      });

    socket.join(currentUserId);
    if (isAdminRole(role)) socket.join(ADMIN_ROOM);
    if (socket.data.observe) socket.join(socket.data.observe);
    // Add the user to the online users set
    onlineUsers.add(currentUserId);
    console.log('A user connected', currentUserId);
    // Automatically emit active admins when a user connects
    await emitActiveAdmins(); 
    // Handle message events
    await handleMessageData(currentUserId, role, socket, io, onlineUsers); 
    // Handle partner events
    await handlePartnerData(currentUserId, role, socket, io); 
    // Handle user disconnection
    socket.on('disconnect', async () => {
      console.log('A user disconnected', currentUserId);
      // Remove user from online users
      onlineUsers.delete(currentUserId); 
      // Automatically emit active admins when a user disconnects
      await emitActiveAdmins();
    });
  });
};

module.exports = socket;

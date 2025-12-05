const express = require('express');
const http = require('http');
// const socketIo = require('socket.io'); // Eliminado en favor de { Server }
const cors = require('cors');
const path = require('path');

const app = express();
const server = http.createServer(app);

// Usar el puerto del servidor o 3000 por defecto (para desarrollo local)
const PORT = process.env.PORT || 3000;



const { Server } = require('socket.io');

// Configuración laxa de CORS para evitar errores
app.use(cors());

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(express.static(__dirname));

// Ruta de salud para verificar que el servidor está corriendo
app.get('/', (req, res) => {
  res.send('Servidor de señalización WebRTC funcionando correctamente');
});

// Ruta para el panel de admin
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Almacenar usuarios esperando por género
const waitingUsers = {
  male: [],
  female: []
};

// Almacenar parejas conectadas
const pairs = new Map();

// Sistema de administración
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // Cambia esto en producción
const bannedUsers = new Set(); // Socket IDs baneados
const adminSockets = new Set(); // Sockets de administradores conectados
const userInfo = new Map(); // Información de usuarios: { socketId: { gender, connectedAt, partnerId } }

io.on('connection', (socket) => {
  console.log('Usuario conectado:', socket.id);

  // Verificar si el usuario está baneado
  if (bannedUsers.has(socket.id)) {
    console.log('Usuario baneado intentó conectarse:', socket.id);
    socket.emit('banned');
    socket.disconnect();
    return;
  }

  // Almacenar información del usuario
  userInfo.set(socket.id, {
    gender: null,
    connectedAt: new Date(),
    partnerId: null,
    isAdmin: false
  });

  socket.on('join-queue', (data) => {
    const { gender } = data;
    const oppositeGender = gender === 'male' ? 'female' : 'male';

    // Actualizar información del usuario
    const info = userInfo.get(socket.id);
    if (info) {
      info.gender = gender;
    }

    // Remover de cualquier cola previa
    waitingUsers.male = waitingUsers.male.filter(id => id !== socket.id);
    waitingUsers.female = waitingUsers.female.filter(id => id !== socket.id);

    // Verificar si hay alguien esperando del género opuesto
    if (waitingUsers[oppositeGender].length > 0) {
      const partnerId = waitingUsers[oppositeGender].shift();

      // Crear pareja
      pairs.set(socket.id, partnerId);
      pairs.set(partnerId, socket.id);

      // Actualizar información de parejas
      const userInfo1 = userInfo.get(socket.id);
      const userInfo2 = userInfo.get(partnerId);
      if (userInfo1) userInfo1.partnerId = partnerId;
      if (userInfo2) userInfo2.partnerId = socket.id;

      // Notificar a ambos usuarios (sin nombres)
      io.to(socket.id).emit('matched', {
        partnerId,
        shouldOffer: false
      });

      io.to(partnerId).emit('matched', {
        partnerId: socket.id,
        shouldOffer: true
      });

      console.log(`Pareja creada: ${socket.id} <-> ${partnerId}`);
      console.log(`${partnerId} iniciará la oferta`);

      // Notificar a los admins
      notifyAdmins('new-pair', { user1: socket.id, user2: partnerId });
    } else {
      // Agregar a la cola de espera
      waitingUsers[gender].push(socket.id);
      socket.emit('waiting');
      console.log(`Usuario ${socket.id} esperando (${gender})`);
    }
  });

  socket.on('offer', (data) => {
    const { offer, to } = data;
    io.to(to).emit('offer', { offer, from: socket.id });
  });

  socket.on('answer', (data) => {
    const { answer, to } = data;
    io.to(to).emit('answer', { answer, from: socket.id });
  });

  socket.on('ice-candidate', (data) => {
    const { candidate, to } = data;
    io.to(to).emit('ice-candidate', { candidate, from: socket.id });
  });

  socket.on('message', (data) => {
    const { message, to } = data;
    io.to(to).emit('message', {
      message,
      from: socket.id
    });
  });


  socket.on('next', () => {
    const partnerId = pairs.get(socket.id);

    if (partnerId) {
      // Notificar al compañero que se desconectó
      io.to(partnerId).emit('partner-disconnected');
      pairs.delete(partnerId);
    }

    pairs.delete(socket.id);

    // Remover de colas
    waitingUsers.male = waitingUsers.male.filter(id => id !== socket.id);
    waitingUsers.female = waitingUsers.female.filter(id => id !== socket.id);

    socket.emit('disconnected');
  });

  socket.on('disconnect', () => {
    const partnerId = pairs.get(socket.id);

    if (partnerId) {
      io.to(partnerId).emit('partner-disconnected');
      pairs.delete(partnerId);

      // Actualizar información del compañero
      const partnerInfo = userInfo.get(partnerId);
      if (partnerInfo) {
        partnerInfo.partnerId = null;
      }
    }

    pairs.delete(socket.id);
    waitingUsers.male = waitingUsers.male.filter(id => id !== socket.id);
    waitingUsers.female = waitingUsers.female.filter(id => id !== socket.id);

    // Remover información del usuario
    userInfo.delete(socket.id);

    // Si era admin, removerlo de la lista
    adminSockets.delete(socket.id);

    console.log('Usuario desconectado:', socket.id);

    // Notificar a los admins
    notifyAdmins('user-disconnected', { socketId: socket.id });
  });

  // ========== EVENTOS DE ADMINISTRACIÓN ==========

  socket.on('admin-login', (data) => {
    const { password } = data;

    if (password === ADMIN_PASSWORD) {
      adminSockets.add(socket.id);
      const info = userInfo.get(socket.id);
      if (info) {
        info.isAdmin = true;
      }

      socket.emit('admin-login-success');
      console.log('Admin conectado:', socket.id);

      // Enviar estadísticas iniciales
      sendAdminStats(socket);
    } else {
      socket.emit('admin-login-error', { message: 'Contraseña incorrecta' });
    }
  });

  socket.on('admin-get-stats', () => {
    if (!adminSockets.has(socket.id)) {
      socket.emit('admin-error', { message: 'No autorizado' });
      return;
    }
    sendAdminStats(socket);
  });


  socket.on('admin-ban-user', (data) => {
    if (!adminSockets.has(socket.id)) {
      socket.emit('admin-error', { message: 'No autorizado' });
      return;
    }

    const { socketId } = data;
    bannedUsers.add(socketId);

    // Desconectar al usuario baneado
    const userSocket = io.sockets.sockets.get(socketId);
    if (userSocket) {
      userSocket.emit('banned');
      userSocket.disconnect();
    }

    console.log(`Usuario ${socketId} baneado por admin ${socket.id}`);
    notifyAdmins('user-banned', { socketId, bannedBy: socket.id });
    sendAdminStats(socket);
  });

  socket.on('admin-unban-user', (data) => {
    if (!adminSockets.has(socket.id)) {
      socket.emit('admin-error', { message: 'No autorizado' });
      return;
    }

    const { socketId } = data;
    bannedUsers.delete(socketId);

    console.log(`Usuario ${socketId} desbaneado por admin ${socket.id}`);
    notifyAdmins('user-unbanned', { socketId, unbannedBy: socket.id });
    sendAdminStats(socket);
  });

  socket.on('admin-disconnect-user', (data) => {
    if (!adminSockets.has(socket.id)) {
      socket.emit('admin-error', { message: 'No autorizado' });
      return;
    }

    const { socketId } = data;
    const userSocket = io.sockets.sockets.get(socketId);

    if (userSocket) {
      const partnerId = pairs.get(socketId);
      if (partnerId) {
        io.to(partnerId).emit('partner-disconnected');
        pairs.delete(partnerId);
      }

      userSocket.emit('admin-disconnected');
      userSocket.disconnect();

      console.log(`Usuario ${socketId} desconectado por admin ${socket.id}`);
      notifyAdmins('user-disconnected-by-admin', { socketId, disconnectedBy: socket.id });
      sendAdminStats(socket);
    } else {
      socket.emit('admin-error', { message: 'Usuario no encontrado' });
    }
  });
});

// Función para enviar estadísticas a un admin
function sendAdminStats(adminSocket) {
  const activeCalls = Array.from(pairs.entries()).map(([user1, user2]) => ({
    user1,
    user2,
    user1Info: userInfo.get(user1) || {},
    user2Info: userInfo.get(user2) || {}
  }));

  const stats = {
    totalUsers: userInfo.size,
    activeCalls: activeCalls.length,
    waitingUsers: {
      male: waitingUsers.male.length,
      female: waitingUsers.female.length
    },
    bannedUsers: bannedUsers.size,
    activeAdmins: adminSockets.size,
    activeCallsList: activeCalls,
    waitingUsersList: {
      male: waitingUsers.male,
      female: waitingUsers.female
    },
    allUsers: Array.from(userInfo.entries()).map(([socketId, info]) => ({
      socketId,
      ...info
    })),
    bannedUsersList: Array.from(bannedUsers) // Lista de usuarios baneados
  };

  adminSocket.emit('admin-stats', stats);
}

// Función para notificar a todos los admins
function notifyAdmins(event, data) {
  adminSockets.forEach(adminId => {
    const adminSocket = io.sockets.sockets.get(adminId);
    if (adminSocket) {
      adminSocket.emit('admin-notification', { event, data });
      // Actualizar estadísticas
      sendAdminStats(adminSocket);
    }
  });
}

// Iniciar servidor
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
});

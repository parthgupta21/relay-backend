const nodemailer = require("nodemailer");

const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT),
  secure: process.env.SMTP_SECURE === "true",
  auth: process.env.SMTP_USER
    ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    : undefined,
});

const send = async (to, subject, text) => {
  try {
    await transport.sendMail({
      from: process.env.MAIL_FROM,
      to,
      subject,
      text,
    });
  } catch (err) {
    console.error("email send failed", subject, err.message);
  }
};

exports.sendVerification = (to, token) =>
  send(
    to,
    "Verify your RELAY email",
    `Verify your email: ${process.env.APP_BASE_URL}/verify?token=${token}`,
  );

exports.sendPasswordReset = (to, token) =>
  send(
    to,
    "Reset your RELAY password",
    `Reset your password: ${process.env.APP_BASE_URL}/reset-password?token=${token}`,
  );

exports.sendSignupAttempt = (to) =>
  send(
    to,
    "Sign-up attempt on your RELAY account",
    "Someone tried to sign up with this email address. If it was you, log in or reset your password instead. Otherwise ignore this message.",
  );

exports.sendInvite = (to, { ownerEmail, token }) =>
  send(
    to,
    "You are invited to a RELAY workspace",
    `${ownerEmail} invites you to work in their RELAY workspace: ${process.env.APP_BASE_URL}/invite?token=${token}\n\nThe link works for 7 days and only for the account with this email address. If you do not have one yet, sign up with this address first and then open the link again.`,
  );

exports.sendDestinationFailing = (to, { destination, endpoint, since }) =>
  send(
    to,
    "A RELAY destination is failing",
    `Deliveries to destination "${destination}" on endpoint "${endpoint}" have been failing since ${new Date(since).toISOString()}. RELAY keeps retrying. Check it at ${process.env.APP_BASE_URL}/app/endpoints.`,
  );

exports.sendDestinationPaused = (to, { destination, endpoint, since }) =>
  send(
    to,
    "A RELAY destination was paused",
    `Destination "${destination}" on endpoint "${endpoint}" has been failing since ${new Date(since).toISOString()}, so RELAY paused it. New events are still stored but are not delivered to it. Fix the receiver, then turn it back on at ${process.env.APP_BASE_URL}/app/endpoints.`,
  );

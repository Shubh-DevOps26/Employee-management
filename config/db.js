const mysql = require('mysql2/promise');

let pool;

async function initDatabase() {
  const host = process.env.DB_HOST || 'localhost';
  const port = Number(process.env.DB_PORT || 3306);
  const user = process.env.DB_USER || 'root';
  const password = process.env.DB_PASSWORD || '';
  const database = process.env.DB_NAME || 'employee_manager';

  // 1) Database create karo (agar nahi hai)
  const conn = await mysql.createConnection({ host, port, user, password });
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
  await conn.end();

  // 2) Connection pool (concurrent requests ke liye)
  pool = mysql.createPool({
    host, port, user, password, database,
    waitForConnections: true,
    connectionLimit: 10,
    dateStrings: true
  });

  // 3) Tables create karo
  await pool.query(`
    CREATE TABLE IF NOT EXISTS employees (
      id INT AUTO_INCREMENT PRIMARY KEY,
      emp_code VARCHAR(20) NOT NULL UNIQUE,
      full_name VARCHAR(100) NOT NULL,
      email VARCHAR(150) NOT NULL UNIQUE,
      phone VARCHAR(15) NOT NULL,
      department VARCHAR(50) NOT NULL,
      designation VARCHAR(80) NOT NULL,
      gender VARCHAR(10) NOT NULL DEFAULT 'Male',
      dob DATE DEFAULT NULL,
      salary DECIMAL(10,2) NOT NULL,
      joining_date DATE NOT NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'Active',
      exit_date DATE DEFAULT NULL,
      avatar VARCHAR(255) DEFAULT NULL,
      marital_status VARCHAR(20) DEFAULT NULL,
      blood_group VARCHAR(10) DEFAULT NULL,
      emergency_contact_name VARCHAR(100) DEFAULT NULL,
      emergency_contact_relation VARCHAR(50) DEFAULT NULL,
      emergency_contact_phone VARCHAR(20) DEFAULT NULL,
      current_address TEXT DEFAULT NULL,
      permanent_address TEXT DEFAULT NULL,
      city VARCHAR(50) DEFAULT NULL,
      state VARCHAR(50) DEFAULT NULL,
      pincode VARCHAR(20) DEFAULT NULL,
      bank_name VARCHAR(100) DEFAULT NULL,
      account_holder VARCHAR(100) DEFAULT NULL,
      account_number VARCHAR(50) DEFAULT NULL,
      ifsc_code VARCHAR(20) DEFAULT NULL,
      branch_name VARCHAR(100) DEFAULT NULL,
      manager_id INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

  // Existing table columns auto-migration
  const columnsToAdd = [
    "ALTER TABLE employees ADD COLUMN avatar VARCHAR(255) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN gender VARCHAR(10) NOT NULL DEFAULT 'Male'",
    "ALTER TABLE employees ADD COLUMN dob DATE DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN status VARCHAR(30) NOT NULL DEFAULT 'Active'",
    "ALTER TABLE employees MODIFY COLUMN status VARCHAR(30) NOT NULL DEFAULT 'Active'",
    "ALTER TABLE employees ADD COLUMN exit_date DATE DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN marital_status VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN blood_group VARCHAR(10) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN emergency_contact_name VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN emergency_contact_relation VARCHAR(50) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN emergency_contact_phone VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN current_address TEXT DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN permanent_address TEXT DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN city VARCHAR(50) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN state VARCHAR(50) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN pincode VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN bank_name VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN account_holder VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN account_number VARCHAR(50) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN ifsc_code VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN branch_name VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE employees ADD COLUMN manager_id INT DEFAULT NULL"
  ];
  for (const q of columnsToAdd) {
    try { await pool.query(q); } catch (_) {}
  }

  // Update existing female names to 'Female' if previously defaulted to 'Male'
  try {
    await pool.query(`
      UPDATE employees 
      SET gender = 'Female' 
      WHERE (full_name LIKE '%Saloni%' OR full_name LIKE '%Shravani%' OR full_name LIKE '%Pooja%' OR full_name LIKE '%Sneha%' OR full_name LIKE '%Neha%' OR full_name LIKE '%Priya%' OR full_name LIKE '%Ananya%')
        AND gender = 'Male'
    `);
  } catch (_) {}

  // Employee Documents table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS employee_documents (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      doc_type VARCHAR(50) NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      file_url VARCHAR(500) NOT NULL,
      file_size INT DEFAULT 0,
      storage_type VARCHAR(20) DEFAULT 'local',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`);

  // Attendance table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS attendance (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      date DATE NOT NULL,
      status ENUM('Present', 'Absent', 'Half Day') NOT NULL DEFAULT 'Present',
      notes VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_emp_date (employee_id, date),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`);

  // Leaves table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leaves (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      leave_type VARCHAR(50) NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      days INT NOT NULL DEFAULT 1,
      reason TEXT NOT NULL,
      status ENUM('Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'Pending',
      admin_remark VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`);

  // Payroll table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payroll (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      month VARCHAR(7) NOT NULL,
      gross_salary DECIMAL(10,2) NOT NULL,
      basic DECIMAL(10,2) NOT NULL,
      hra DECIMAL(10,2) NOT NULL,
      allowances DECIMAL(10,2) NOT NULL,
      pf_deduction DECIMAL(10,2) NOT NULL DEFAULT 0,
      tax_deduction DECIMAL(10,2) NOT NULL DEFAULT 0,
      lop_deduction DECIMAL(10,2) NOT NULL DEFAULT 0,
      net_salary DECIMAL(10,2) NOT NULL,
      working_days INT NOT NULL DEFAULT 30,
      paid_days INT NOT NULL DEFAULT 30,
      status ENUM('Generated', 'Paid') NOT NULL DEFAULT 'Generated',
      payment_date DATE DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_emp_month (employee_id, month),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )`);

  // Check-in / Check-out columns for Attendance
  const attCols = [
    "ALTER TABLE attendance ADD COLUMN check_in_time VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE attendance ADD COLUMN check_out_time VARCHAR(20) DEFAULT NULL",
    "ALTER TABLE attendance ADD COLUMN work_hours DECIMAL(4,2) DEFAULT NULL"
  ];
  for (const q of attCols) {
    try { await pool.query(q); } catch (_) {}
  }

  // Users Table with Role (admin, hr, employee)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT DEFAULT NULL,
      username VARCHAR(80) NOT NULL UNIQUE,
      email VARCHAR(150) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      salt VARCHAR(64) NOT NULL,
      role ENUM('admin', 'hr', 'employee') NOT NULL DEFAULT 'employee',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // Notifications Table for Employee Self-Service
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      title VARCHAR(150) NOT NULL,
      message TEXT NOT NULL,
      type VARCHAR(30) NOT NULL DEFAULT 'info',
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      link_url VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // Birthday & Anniversary Wishes Tracking Table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS celebration_wishes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      employee_id INT NOT NULL,
      sender_user_id INT NOT NULL,
      sender_name VARCHAR(100) NOT NULL,
      celebration_type ENUM('birthday', 'anniversary') NOT NULL,
      wish_date DATE NOT NULL,
      message TEXT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_wish_day (employee_id, sender_user_id, celebration_type, wish_date),
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Employee Recognition & Kudos Tables
  await pool.query(`
    CREATE TABLE IF NOT EXISTS recognitions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      recipient_id INT NOT NULL,
      sender_user_id INT DEFAULT NULL,
      sender_name VARCHAR(100) NOT NULL,
      sender_role VARCHAR(30) DEFAULT 'employee',
      badge_type VARCHAR(50) NOT NULL,
      badge_emoji VARCHAR(20) NOT NULL DEFAULT '🏆',
      points INT NOT NULL DEFAULT 25,
      message TEXT NOT NULL,
      likes_count INT NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (recipient_id) REFERENCES employees(id) ON DELETE CASCADE,
      FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS recognition_likes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      recognition_id INT NOT NULL,
      user_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_rec_like (recognition_id, user_id),
      FOREIGN KEY (recognition_id) REFERENCES recognitions(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Internal Chat Messages Table (Channels + Direct Messages)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      sender_user_id INT NOT NULL,
      sender_name VARCHAR(100) NOT NULL,
      sender_role VARCHAR(30) NOT NULL DEFAULT 'employee',
      sender_avatar VARCHAR(255) DEFAULT NULL,
      recipient_user_id INT DEFAULT NULL,
      channel VARCHAR(60) NOT NULL DEFAULT 'general',
      message TEXT NOT NULL,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Meeting Scheduler & Participants Tables
  await pool.query(`
    CREATE TABLE IF NOT EXISTS meetings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(150) NOT NULL,
      description TEXT DEFAULT NULL,
      meeting_date DATE NOT NULL,
      start_time VARCHAR(10) NOT NULL,
      end_time VARCHAR(10) NOT NULL,
      meeting_type VARCHAR(40) NOT NULL DEFAULT 'Team Sync',
      location_or_link VARCHAR(255) DEFAULT NULL,
      organizer_user_id INT NOT NULL,
      organizer_name VARCHAR(100) NOT NULL,
      status ENUM('Scheduled', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Scheduled',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (organizer_user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS meeting_participants (
      id INT AUTO_INCREMENT PRIMARY KEY,
      meeting_id INT NOT NULL,
      employee_id INT NOT NULL,
      rsvp_status ENUM('Pending', 'Accepted', 'Declined') NOT NULL DEFAULT 'Pending',
      UNIQUE KEY uniq_meet_emp (meeting_id, employee_id),
      FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // Seed default admin and hr accounts if not present
  try {
    const { hashPassword } = require('../utils/auth');

    // Admin
    const [adminExists] = await pool.query("SELECT id FROM users WHERE email = 'admin@company.com' OR role = 'admin'");
    if (!adminExists.length) {
      const { hash, salt } = hashPassword('Admin@123');
      await pool.query(
        "INSERT INTO users (employee_id, username, email, password_hash, salt, role) VALUES (NULL, 'admin', 'admin@company.com', ?, ?, 'admin')",
        [hash, salt]
      );
    }

    // HR
    const [hrExists] = await pool.query("SELECT id FROM users WHERE email = 'hr@company.com' OR username = 'hr'");
    if (!hrExists.length) {
      const { hash, salt } = hashPassword('Hr@123');
      await pool.query(
        "INSERT INTO users (employee_id, username, email, password_hash, salt, role) VALUES (NULL, 'hr', 'hr@company.com', ?, ?, 'hr')",
        [hash, salt]
      );
    }

    // Provision user accounts for any existing employees
    const [allEmps] = await pool.query("SELECT id, emp_code, email, full_name FROM employees");
    for (const emp of allEmps) {
      const [u] = await pool.query("SELECT id FROM users WHERE employee_id = ? OR email = ?", [emp.id, emp.email]);
      if (!u.length) {
        const { hash, salt } = hashPassword('Emp@123');
        const username = emp.emp_code.toLowerCase().replace(/[^a-z0-9]/g, '') || `emp_${emp.id}`;
        try {
          await pool.query(
            "INSERT INTO users (employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, 'employee')",
            [emp.id, username, emp.email, hash, salt]
          );
          await pool.query(
            "INSERT INTO notifications (employee_id, title, message, type) VALUES (?, ?, ?, ?)",
            [emp.id, 'Welcome to Employee Portal', `Hi ${emp.full_name}, welcome to your Employee Self-Service portal! You can check-in, apply leaves, and view payslips here.`, 'info']
          );
        } catch (_) {}
      }
    }
  } catch (err) {
    console.error('Error seeding default users:', err.message);
  }

  console.log(`MySQL connected. Database "${database}" ready with all tables.`);
}

const getPool = () => pool;

module.exports = { initDatabase, getPool };

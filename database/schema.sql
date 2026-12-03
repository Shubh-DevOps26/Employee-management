-- Multi-Company SaaS Employee Management Schema
-- Optional: server start hote hi ye sab automatically create & migrate ho jata hai.
CREATE DATABASE IF NOT EXISTS employee_manager;
USE employee_manager;

-- Companies (Tenants) Table
CREATE TABLE IF NOT EXISTS companies (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_code VARCHAR(30) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  slug VARCHAR(100) NOT NULL UNIQUE,
  industry VARCHAR(80) DEFAULT 'Technology',
  plan ENUM('Free', 'Pro', 'Enterprise') NOT NULL DEFAULT 'Pro',
  status ENUM('Active', 'Suspended') NOT NULL DEFAULT 'Active',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Employees Table (Scoped per company_id)
CREATE TABLE IF NOT EXISTS employees (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  emp_code VARCHAR(20) NOT NULL,
  full_name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL,
  phone VARCHAR(15) NOT NULL,
  department VARCHAR(50) NOT NULL,
  designation VARCHAR(80) NOT NULL,
  gender ENUM('Male', 'Female', 'Other') NOT NULL DEFAULT 'Male',
  dob DATE DEFAULT NULL,
  salary DECIMAL(10,2) NOT NULL,
  joining_date DATE NOT NULL,
  status ENUM('Active', 'Probation', 'Resigned', 'Terminated') NOT NULL DEFAULT 'Active',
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
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_comp_emp_code (company_id, emp_code),
  UNIQUE KEY uniq_comp_email (company_id, email),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (manager_id) REFERENCES employees(id) ON DELETE SET NULL
);

-- Employee Documents Table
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
);

-- Attendance Table (Scoped per company_id)
CREATE TABLE IF NOT EXISTS attendance (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  employee_id INT NOT NULL,
  date DATE NOT NULL,
  status ENUM('Present', 'Absent', 'Half Day') NOT NULL DEFAULT 'Present',
  check_in_time VARCHAR(20) DEFAULT NULL,
  check_out_time VARCHAR(20) DEFAULT NULL,
  work_hours DECIMAL(4,2) DEFAULT 0.00,
  notes VARCHAR(255) DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_emp_date (employee_id, date),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Leaves Table (Scoped per company_id)
CREATE TABLE IF NOT EXISTS leaves (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  employee_id INT NOT NULL,
  leave_type VARCHAR(50) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  days INT NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  status ENUM('Pending', 'Approved', 'Rejected') NOT NULL DEFAULT 'Pending',
  admin_remark VARCHAR(255) DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Payroll Table (Scoped per company_id)
CREATE TABLE IF NOT EXISTS payroll (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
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
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Users Table (Multi-Tenant RBAC: super_admin, admin, hr, employee)
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  employee_id INT DEFAULT NULL,
  username VARCHAR(80) NOT NULL UNIQUE,
  email VARCHAR(150) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  salt VARCHAR(64) NOT NULL,
  role ENUM('super_admin', 'admin', 'hr', 'employee') NOT NULL DEFAULT 'employee',
  last_seen_at DATETIME DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Notifications Table (Scoped per company_id)
CREATE TABLE IF NOT EXISTS notifications (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  employee_id INT NOT NULL,
  title VARCHAR(150) NOT NULL,
  message TEXT NOT NULL,
  type VARCHAR(30) NOT NULL DEFAULT 'info',
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  link_url VARCHAR(255) DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

-- Birthday & Anniversary Wishes Tracking
CREATE TABLE IF NOT EXISTS celebration_wishes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  employee_id INT NOT NULL,
  sender_user_id INT NOT NULL,
  sender_name VARCHAR(100) NOT NULL,
  celebration_type ENUM('birthday', 'anniversary') NOT NULL,
  wish_date DATE NOT NULL,
  message TEXT DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_wish_day (employee_id, sender_user_id, celebration_type, wish_date),
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Employee Recognition & Kudos
CREATE TABLE IF NOT EXISTS recognitions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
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
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (recipient_id) REFERENCES employees(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS recognition_likes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  recognition_id INT NOT NULL,
  user_id INT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_rec_like (recognition_id, user_id),
  FOREIGN KEY (recognition_id) REFERENCES recognitions(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Internal Chat Messages (Tenant-Isolated Channels + DMs)
CREATE TABLE IF NOT EXISTS chat_messages (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
  sender_user_id INT NOT NULL,
  sender_name VARCHAR(100) NOT NULL,
  sender_role VARCHAR(30) NOT NULL DEFAULT 'employee',
  sender_avatar VARCHAR(255) DEFAULT NULL,
  recipient_user_id INT DEFAULT NULL,
  channel VARCHAR(60) NOT NULL DEFAULT 'general',
  message TEXT DEFAULT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  delivery_status ENUM('sent', 'delivered', 'read') NOT NULL DEFAULT 'sent',
  delivered_at DATETIME DEFAULT NULL,
  read_at DATETIME DEFAULT NULL,
  attachment_url VARCHAR(500) DEFAULT NULL,
  attachment_name VARCHAR(255) DEFAULT NULL,
  attachment_type VARCHAR(100) DEFAULT NULL,
  attachment_size INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS chat_read_receipts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  message_id INT NOT NULL,
  user_id INT NOT NULL,
  reader_name VARCHAR(100) NOT NULL,
  reader_avatar VARCHAR(255) DEFAULT NULL,
  read_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_msg_reader (message_id, user_id),
  FOREIGN KEY (message_id) REFERENCES chat_messages(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Meeting Scheduler & Participants (Scoped per company_id)
CREATE TABLE IF NOT EXISTS meetings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL DEFAULT 1,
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
  FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE,
  FOREIGN KEY (organizer_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS meeting_participants (
  id INT AUTO_INCREMENT PRIMARY KEY,
  meeting_id INT NOT NULL,
  employee_id INT NOT NULL,
  rsvp_status ENUM('Pending', 'Accepted', 'Declined') NOT NULL DEFAULT 'Pending',
  UNIQUE KEY uniq_meet_emp (meeting_id, employee_id),
  FOREIGN KEY (meeting_id) REFERENCES meetings(id) ON DELETE CASCADE,
  FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
);

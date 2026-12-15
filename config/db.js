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

  // 3) Tables create karo (Multi-Company SaaS)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS companies (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_code VARCHAR(30) NOT NULL UNIQUE,
      name VARCHAR(150) NOT NULL,
      slug VARCHAR(100) NOT NULL UNIQUE,
      industry VARCHAR(80) DEFAULT 'Technology',
      plan ENUM('Free', 'Pro', 'Enterprise') NOT NULL DEFAULT 'Pro',
      status ENUM('Active', 'Suspended') NOT NULL DEFAULT 'Active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);

  // Seed default Company #1 so existing single-tenant records remain intact
  await pool.query(`
    INSERT IGNORE INTO companies (id, company_code, name, slug, industry, plan, status)
    VALUES (1, 'COMP01', 'Default Organization', 'default-organization', 'Technology', 'Enterprise', 'Active')
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS employees (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      emp_code VARCHAR(20) NOT NULL,
      full_name VARCHAR(100) NOT NULL,
      email VARCHAR(150) NOT NULL,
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
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_comp_emp_code (company_id, emp_code),
      UNIQUE KEY uniq_comp_email (company_id, email)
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
      full_name VARCHAR(120) DEFAULT NULL,
      password_hash VARCHAR(255) NOT NULL,
      salt VARCHAR(64) NOT NULL,
      role ENUM('admin', 'hr', 'employee') NOT NULL DEFAULT 'employee',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);
  try { await pool.query('ALTER TABLE users ADD COLUMN full_name VARCHAR(120) DEFAULT NULL'); } catch (_) {}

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

  // Internal Chat Messages Table (Channels + Direct Messages + Delivery Status + Attachments)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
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
      FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (recipient_user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Per-User Read Receipts Table for Channels & DMs
  await pool.query(`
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
    )
  `);

  // Safe migrations for existing users & chat_messages tables
  const chatMigrations = [
    "ALTER TABLE users ADD COLUMN last_seen_at DATETIME DEFAULT NULL",
    "ALTER TABLE chat_messages MODIFY COLUMN message TEXT DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN delivery_status ENUM('sent', 'delivered', 'read') NOT NULL DEFAULT 'sent'",
    "ALTER TABLE chat_messages ADD COLUMN delivered_at DATETIME DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN read_at DATETIME DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN attachment_url VARCHAR(500) DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN attachment_name VARCHAR(255) DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN attachment_type VARCHAR(100) DEFAULT NULL",
    "ALTER TABLE chat_messages ADD COLUMN attachment_size INT DEFAULT 0"
  ];
  for (const q of chatMigrations) {
    try { await pool.query(q); } catch (_) {}
  }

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

  // SaaS Demo & Contact Requests Table (Landing Page)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_requests (
      id INT AUTO_INCREMENT PRIMARY KEY,
      full_name VARCHAR(120) NOT NULL,
      email VARCHAR(150) NOT NULL,
      phone VARCHAR(30) DEFAULT NULL,
      company_name VARCHAR(150) DEFAULT NULL,
      team_size VARCHAR(40) DEFAULT '1-25',
      message TEXT DEFAULT NULL,
      status ENUM('New', 'Contacted', 'Converted') NOT NULL DEFAULT 'New',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 1. Task & Project Tracker
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      title VARCHAR(180) NOT NULL,
      description TEXT DEFAULT NULL,
      project_name VARCHAR(100) NOT NULL DEFAULT 'General',
      assigned_to_emp_id INT DEFAULT NULL,
      assigned_by_user_id INT DEFAULT NULL,
      priority ENUM('Low', 'Medium', 'High', 'Urgent') NOT NULL DEFAULT 'Medium',
      status ENUM('Pending', 'In Progress', 'Review', 'Done') NOT NULL DEFAULT 'Pending',
      due_date DATE DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assigned_to_emp_id) REFERENCES employees(id) ON DELETE SET NULL
    )
  `);

  // 2. Performance Reviews & OKRs / KPIs
  await pool.query(`
    CREATE TABLE IF NOT EXISTS performance_reviews (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      reviewer_user_id INT DEFAULT NULL,
      review_period VARCHAR(60) NOT NULL,
      goal_title VARCHAR(180) NOT NULL,
      self_rating TINYINT DEFAULT NULL,
      manager_rating TINYINT DEFAULT NULL,
      self_comment TEXT DEFAULT NULL,
      manager_feedback TEXT DEFAULT NULL,
      status ENUM('Self Review', 'Manager Review', 'Completed') NOT NULL DEFAULT 'Self Review',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 3. Shift & Roster Scheduling
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shifts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      name VARCHAR(80) NOT NULL,
      start_time VARCHAR(10) NOT NULL,
      end_time VARCHAR(10) NOT NULL,
      grace_minutes INT NOT NULL DEFAULT 15,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS employee_shifts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      shift_id INT NOT NULL,
      effective_from DATE NOT NULL,
      notes VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
      FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE
    )
  `);

  // 4. Expense & Reimbursement Claims
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      title VARCHAR(160) NOT NULL,
      category ENUM('Travel', 'Internet', 'Food', 'Equipment', 'Other') NOT NULL DEFAULT 'Other',
      amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      expense_date DATE NOT NULL,
      receipt_url VARCHAR(500) DEFAULT NULL,
      description TEXT DEFAULT NULL,
      payroll_month VARCHAR(7) DEFAULT NULL,
      reimbursement_status ENUM('Not Synced', 'Queued for Payroll', 'Paid in Payroll') NOT NULL DEFAULT 'Not Synced',
      payroll_id INT DEFAULT NULL,
      status ENUM('Pending', 'Approved', 'Rejected', 'Reimbursed') NOT NULL DEFAULT 'Pending',
      admin_remark VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 5. Company Asset Management
  await pool.query(`
    CREATE TABLE IF NOT EXISTS assets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      asset_code VARCHAR(40) NOT NULL,
      name VARCHAR(140) NOT NULL,
      category ENUM('Laptop', 'Phone', 'ID Card', 'Monitor', 'Other') NOT NULL DEFAULT 'Laptop',
      serial_number VARCHAR(100) DEFAULT NULL,
      assigned_to_emp_id INT DEFAULT NULL,
      assigned_date DATE DEFAULT NULL,
      status ENUM('Available', 'Assigned', 'Maintenance', 'Retired') NOT NULL DEFAULT 'Available',
      notes VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (assigned_to_emp_id) REFERENCES employees(id) ON DELETE SET NULL
    )
  `);

  // 6. Salary Advance & Loan Requests
  await pool.query(`
    CREATE TABLE IF NOT EXISTS salary_advances (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      reason TEXT NOT NULL,
      installments INT NOT NULL DEFAULT 3,
      monthly_deduction DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      remaining_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
      status ENUM('Pending', 'Approved', 'Rejected', 'Closed') NOT NULL DEFAULT 'Pending',
      admin_remark VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 7. Recruitment / ATS (Jobs & Candidates)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS job_openings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      title VARCHAR(150) NOT NULL,
      department VARCHAR(80) NOT NULL DEFAULT 'Engineering',
      employment_type VARCHAR(40) NOT NULL DEFAULT 'Full-Time',
      location VARCHAR(100) NOT NULL DEFAULT 'Remote / Hybrid',
      openings INT NOT NULL DEFAULT 1,
      description TEXT DEFAULT NULL,
      status ENUM('Open', 'Closed') NOT NULL DEFAULT 'Open',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS candidates (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      job_id INT NOT NULL,
      full_name VARCHAR(120) NOT NULL,
      email VARCHAR(150) NOT NULL,
      phone VARCHAR(30) DEFAULT NULL,
      experience VARCHAR(40) DEFAULT '1-3 yrs',
      resume_url VARCHAR(500) DEFAULT NULL,
      resume_name VARCHAR(180) DEFAULT NULL,
      portfolio_url VARCHAR(300) DEFAULT NULL,
      source ENUM('Internal', 'Careers Portal') NOT NULL DEFAULT 'Internal',
      stage ENUM('Applied', 'Screening', 'Interview', 'Offered', 'Hired', 'Rejected') NOT NULL DEFAULT 'Applied',
      notes TEXT DEFAULT NULL,
      hired_employee_id INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (job_id) REFERENCES job_openings(id) ON DELETE CASCADE
    )
  `);

  // 8. Onboarding & Offboarding Checklists
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checklists (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      checklist_type ENUM('Onboarding', 'Offboarding') NOT NULL DEFAULT 'Onboarding',
      task_title VARCHAR(180) NOT NULL,
      category VARCHAR(60) NOT NULL DEFAULT 'HR',
      is_completed BOOLEAN NOT NULL DEFAULT FALSE,
      completed_at DATETIME DEFAULT NULL,
      due_date DATE DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 9. Company Holidays & Policies Hub
  await pool.query(`
    CREATE TABLE IF NOT EXISTS company_holidays (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      title VARCHAR(140) NOT NULL,
      holiday_date DATE NOT NULL,
      holiday_type ENUM('Public', 'Optional', 'Company') NOT NULL DEFAULT 'Public',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS company_policies (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      title VARCHAR(160) NOT NULL,
      category VARCHAR(60) NOT NULL DEFAULT 'General HR',
      summary TEXT NOT NULL,
      doc_url VARCHAR(500) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 10. HR Helpdesk / Support Tickets
  await pool.query(`
    CREATE TABLE IF NOT EXISTS support_tickets (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      subject VARCHAR(180) NOT NULL,
      category ENUM('HR', 'Payroll', 'IT', 'Facilities', 'Other') NOT NULL DEFAULT 'HR',
      priority ENUM('Low', 'Medium', 'High') NOT NULL DEFAULT 'Medium',
      description TEXT NOT NULL,
      status ENUM('Open', 'In Progress', 'Resolved', 'Closed') NOT NULL DEFAULT 'Open',
      admin_reply TEXT DEFAULT NULL,
      replied_by_name VARCHAR(120) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 11. Activity Audit Logs
  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      actor_user_id INT DEFAULT NULL,
      actor_name VARCHAR(120) NOT NULL,
      actor_role VARCHAR(30) NOT NULL,
      action VARCHAR(80) NOT NULL,
      entity_type VARCHAR(60) NOT NULL,
      entity_id VARCHAR(40) DEFAULT NULL,
      details TEXT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 12. Digital Offer, Increment & Experience Letters (with E-Sign)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hr_letters (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      employee_id INT NOT NULL,
      letter_type ENUM('Offer Letter', 'Increment Letter', 'Experience Letter', 'Relieving Letter', 'Bonafide Letter') NOT NULL DEFAULT 'Offer Letter',
      title VARCHAR(180) NOT NULL,
      reference_no VARCHAR(60) NOT NULL,
      effective_date DATE DEFAULT NULL,
      new_salary DECIMAL(10,2) DEFAULT NULL,
      new_designation VARCHAR(120) DEFAULT NULL,
      body_text TEXT NOT NULL,
      hr_signature_data MEDIUMTEXT DEFAULT NULL,
      hr_signer_name VARCHAR(120) DEFAULT NULL,
      emp_signature_data MEDIUMTEXT DEFAULT NULL,
      emp_signed_at DATETIME DEFAULT NULL,
      status ENUM('Issued', 'Signed') NOT NULL DEFAULT 'Issued',
      created_by_user_id INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    )
  `);

  // 13. AI HR Assistant Copilot Chat History
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ai_chat_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL DEFAULT 1,
      user_id INT NOT NULL,
      prompt TEXT NOT NULL,
      reply TEXT NOT NULL,
      source VARCHAR(30) NOT NULL DEFAULT 'smart-sql',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Seed default admin, hr, and super_admin accounts if not present
  const saasMigrations = [
    "ALTER TABLE companies ADD COLUMN logo_url MEDIUMTEXT DEFAULT NULL",
    "ALTER TABLE companies ADD COLUMN whatsapp_number VARCHAR(30) DEFAULT NULL",
    "ALTER TABLE companies ADD COLUMN whatsapp_api_token TEXT DEFAULT NULL",
    "ALTER TABLE companies ADD COLUMN whatsapp_phone_id VARCHAR(60) DEFAULT NULL",
    "ALTER TABLE companies ADD COLUMN whatsapp_auto_alerts BOOLEAN NOT NULL DEFAULT TRUE",
    "ALTER TABLE candidates ADD COLUMN resume_url VARCHAR(500) DEFAULT NULL",
    "ALTER TABLE candidates ADD COLUMN resume_name VARCHAR(180) DEFAULT NULL",
    "ALTER TABLE candidates ADD COLUMN portfolio_url VARCHAR(300) DEFAULT NULL",
    "ALTER TABLE candidates ADD COLUMN source ENUM('Internal', 'Careers Portal') NOT NULL DEFAULT 'Internal'",
    "ALTER TABLE expenses ADD COLUMN payroll_month VARCHAR(7) DEFAULT NULL",
    "ALTER TABLE expenses ADD COLUMN reimbursement_status ENUM('Not Synced', 'Queued for Payroll', 'Paid in Payroll') NOT NULL DEFAULT 'Not Synced'",
    "ALTER TABLE expenses ADD COLUMN payroll_id INT DEFAULT NULL",
    "ALTER TABLE payroll ADD COLUMN reimbursement_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00",
    "ALTER TABLE demo_requests ADD COLUMN status ENUM('New', 'Contacted', 'Converted') NOT NULL DEFAULT 'New'",
    "ALTER TABLE employees ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE attendance ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE leaves ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE payroll ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE users ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE notifications ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE celebration_wishes ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE recognitions ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE chat_messages ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE meetings ADD COLUMN company_id INT NOT NULL DEFAULT 1",
    "ALTER TABLE users MODIFY COLUMN role ENUM('super_admin', 'admin', 'hr', 'employee') NOT NULL DEFAULT 'employee'"
  ];
  for (const q of saasMigrations) {
    try { await pool.query(q); } catch (_) {}
  }

  // Convert legacy global emp_code/email unique indexes on employees to per-company unique indexes
  try {
    await pool.query('ALTER TABLE employees DROP INDEX emp_code');
  } catch (_) {}
  try {
    await pool.query('ALTER TABLE employees DROP INDEX email');
  } catch (_) {}
  try {
    await pool.query('ALTER TABLE employees ADD UNIQUE KEY uniq_comp_emp_code (company_id, emp_code)');
  } catch (_) {}
  try {
    await pool.query('ALTER TABLE employees ADD UNIQUE KEY uniq_comp_email (company_id, email)');
  } catch (_) {}

  // Backfill company_id on existing child rows from their parent employee/user
  try {
    await pool.query('UPDATE attendance a JOIN employees e ON a.employee_id = e.id SET a.company_id = e.company_id WHERE a.company_id != e.company_id');
    await pool.query('UPDATE leaves l JOIN employees e ON l.employee_id = e.id SET l.company_id = e.company_id WHERE l.company_id != e.company_id');
    await pool.query('UPDATE payroll p JOIN employees e ON p.employee_id = e.id SET p.company_id = e.company_id WHERE p.company_id != e.company_id');
    await pool.query('UPDATE notifications n JOIN employees e ON n.employee_id = e.id SET n.company_id = e.company_id WHERE n.company_id != e.company_id');
  } catch (_) {}

  try {
    const { hashPassword } = require('../utils/auth');

    // Platform Super Admin
    const [saExists] = await pool.query("SELECT id FROM users WHERE role = 'super_admin' OR email = 'superadmin@saas.com'");
    if (!saExists.length) {
      const { hash, salt } = hashPassword('Super@123');
      await pool.query(
        "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (1, NULL, 'superadmin', 'superadmin@saas.com', ?, ?, 'super_admin')",
        [hash, salt]
      );
    }

    // Default Company #1 Admin
    const [adminExists] = await pool.query("SELECT id FROM users WHERE email = 'admin@company.com' OR (role = 'admin' AND company_id = 1)");
    if (!adminExists.length) {
      const { hash, salt } = hashPassword('Admin@123');
      await pool.query(
        "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (1, NULL, 'admin', 'admin@company.com', ?, ?, 'admin')",
        [hash, salt]
      );
    }

    // Default Company #1 HR
    const [hrExists] = await pool.query("SELECT id FROM users WHERE email = 'hr@company.com' OR (username = 'hr' AND company_id = 1)");
    if (!hrExists.length) {
      const { hash, salt } = hashPassword('Hr@123');
      await pool.query(
        "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (1, NULL, 'hr', 'hr@company.com', ?, ?, 'hr')",
        [hash, salt]
      );
    }

    // Provision user accounts for any existing employees
    const [allEmps] = await pool.query("SELECT id, company_id, emp_code, email, full_name FROM employees");
    for (const emp of allEmps) {
      const [u] = await pool.query("SELECT id FROM users WHERE employee_id = ? OR email = ?", [emp.id, emp.email]);
      if (!u.length) {
        const { hash, salt } = hashPassword('Emp@123');
        const username = `${emp.company_id || 1}_${emp.emp_code.toLowerCase().replace(/[^a-z0-9]/g, '') || `emp_${emp.id}`}`;
        try {
          await pool.query(
            "INSERT INTO users (company_id, employee_id, username, email, password_hash, salt, role) VALUES (?, ?, ?, ?, ?, ?, 'employee')",
            [emp.company_id || 1, emp.id, username, emp.email, hash, salt]
          );
          await pool.query(
            "INSERT INTO notifications (company_id, employee_id, title, message, type) VALUES (?, ?, ?, ?, ?)",
            [emp.company_id || 1, emp.id, 'Welcome to Employee Portal', `Hi ${emp.full_name}, welcome to your Employee Self-Service portal! You can check-in, apply leaves, and view payslips here.`, 'info']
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

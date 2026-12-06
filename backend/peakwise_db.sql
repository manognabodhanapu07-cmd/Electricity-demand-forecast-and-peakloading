-- MySQL dump 10.13  Distrib 8.0.46, for Win64 (x86_64)
--
-- Host: localhost    Database: peakwise_db
-- ------------------------------------------------------
-- Server version	8.0.46

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Table structure for table `appliances`
--

DROP TABLE IF EXISTS `appliances`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `appliances` (
  `aname` varchar(100) NOT NULL,
  `avg_power_watts` decimal(10,2) NOT NULL,
  PRIMARY KEY (`aname`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `appliances`
--

LOCK TABLES `appliances` WRITE;
/*!40000 ALTER TABLE `appliances` DISABLE KEYS */;
INSERT INTO `appliances` VALUES ('Air Conditioner',1500.00),('Air Cooler',200.00),('Charger',10.00),('Desktop Computer',200.00),('Dishwasher',1800.00),('Electric Iron',1000.00),('Electric Kettle',1500.00),('Fan',75.00),('Laptop',65.00),('LED Bulb',9.00),('Microwave',1200.00),('Mixer Grinder',500.00),('Refrigerator',180.00),('Rice Cooker',700.00),('Television',120.00),('Tube Light',40.00),('Vacuum Cleaner',1400.00),('Washing Machine',500.00),('Water Heater',2000.00),('Water Pump',750.00);
/*!40000 ALTER TABLE `appliances` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `houses`
--

DROP TABLE IF EXISTS `houses`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `houses` (
  `houseid` varchar(50) NOT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`houseid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `houses`
--

LOCK TABLES `houses` WRITE;
/*!40000 ALTER TABLE `houses` DISABLE KEYS */;
INSERT INTO `houses` VALUES ('h123','2026-12-01 12:57:25');
/*!40000 ALTER TABLE `houses` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `model_storage`
--

DROP TABLE IF EXISTS `model_storage`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_storage` (
  `storage_id` bigint NOT NULL AUTO_INCREMENT,
  `userid` int NOT NULL,
  `houseid` varchar(50) NOT NULL,
  `prediction_id` bigint DEFAULT NULL,
  `hour` int DEFAULT NULL,
  `weekday` int DEFAULT NULL,
  `is_weekend` tinyint DEFAULT NULL,
  `month` int DEFAULT NULL,
  `lag_1` decimal(10,4) DEFAULT NULL,
  `lag_24` decimal(10,4) DEFAULT NULL,
  `lag_168` decimal(10,4) DEFAULT NULL,
  `rolling_mean_24` decimal(10,4) DEFAULT NULL,
  `rolling_mean_168` decimal(10,4) DEFAULT NULL,
  `rolling_std_24` decimal(10,4) DEFAULT NULL,
  `total_appliance_consumption` decimal(10,4) DEFAULT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`storage_id`),
  KEY `userid` (`userid`),
  KEY `houseid` (`houseid`),
  KEY `prediction_id` (`prediction_id`),
  CONSTRAINT `fk_model_storage_user` FOREIGN KEY (`userid`) REFERENCES `users` (`user_id`) ON DELETE CASCADE,
  CONSTRAINT `model_storage_ibfk_2` FOREIGN KEY (`houseid`) REFERENCES `houses` (`houseid`) ON DELETE CASCADE,
  CONSTRAINT `model_storage_ibfk_3` FOREIGN KEY (`prediction_id`) REFERENCES `predictions` (`prediction_id`) ON DELETE SET NULL
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `model_storage`
--

LOCK TABLES `model_storage` WRITE;
/*!40000 ALTER TABLE `model_storage` DISABLE KEYS */;
INSERT INTO `model_storage` VALUES (1,2,'h123',1,11,2,0,12,0.9347,1.2476,0.6020,1.1623,1.1450,0.6622,2.7529,'2026-12-01 12:57:26'),(2,2,'h123',2,11,2,0,12,0.9347,1.2476,0.6020,1.1623,1.1450,0.6622,2.7529,'2026-12-01 13:06:00');
/*!40000 ALTER TABLE `model_storage` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `predictions`
--

DROP TABLE IF EXISTS `predictions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `predictions` (
  `prediction_id` bigint NOT NULL AUTO_INCREMENT,
  `userid` int NOT NULL,
  `houseid` varchar(50) NOT NULL,
  `horizon_hours` int NOT NULL,
  `predicted_kwh` decimal(10,4) NOT NULL,
  `predicted_bill` decimal(10,2) DEFAULT NULL,
  `tariff_per_kwh` decimal(10,4) DEFAULT NULL,
  `currency` varchar(10) DEFAULT 'INR',
  `prediction_date` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`prediction_id`),
  KEY `userid` (`userid`),
  KEY `houseid` (`houseid`),
  CONSTRAINT `fk_predictions_user` FOREIGN KEY (`userid`) REFERENCES `users` (`user_id`) ON DELETE CASCADE,
  CONSTRAINT `predictions_ibfk_2` FOREIGN KEY (`houseid`) REFERENCES `houses` (`houseid`) ON DELETE CASCADE,
  CONSTRAINT `predictions_chk_1` CHECK ((`horizon_hours` in (1,12,24)))
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `predictions`
--

LOCK TABLES `predictions` WRITE;
/*!40000 ALTER TABLE `predictions` DISABLE KEYS */;
INSERT INTO `predictions` VALUES (1,2,'h123',12,1.4406,7.20,5.0000,'INR','2026-12-01 12:57:26'),(2,2,'h123',12,1.4406,7.20,5.0000,'INR','2026-12-01 13:06:00');
/*!40000 ALTER TABLE `predictions` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `readings`
--

DROP TABLE IF EXISTS `readings`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `readings` (
  `reading_id` bigint NOT NULL AUTO_INCREMENT,
  `userid` int NOT NULL,
  `houseid` varchar(50) NOT NULL,
  `aname` varchar(100) NOT NULL,
  `usage_hours` decimal(6,2) NOT NULL,
  `number_of_appliances` int NOT NULL DEFAULT '1',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`reading_id`),
  KEY `userid` (`userid`),
  KEY `houseid` (`houseid`),
  KEY `aname` (`aname`),
  CONSTRAINT `fk_readings_user` FOREIGN KEY (`userid`) REFERENCES `users` (`user_id`) ON DELETE CASCADE,
  CONSTRAINT `readings_ibfk_2` FOREIGN KEY (`houseid`) REFERENCES `houses` (`houseid`) ON DELETE CASCADE,
  CONSTRAINT `readings_ibfk_3` FOREIGN KEY (`aname`) REFERENCES `appliances` (`aname`),
  CONSTRAINT `readings_chk_1` CHECK ((`usage_hours` >= 0)),
  CONSTRAINT `readings_chk_2` CHECK ((`number_of_appliances` > 0))
) ENGINE=InnoDB AUTO_INCREMENT=11 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `readings`
--

LOCK TABLES `readings` WRITE;
/*!40000 ALTER TABLE `readings` DISABLE KEYS */;
INSERT INTO `readings` VALUES (1,2,'h123','Fan',8.00,3,'2026-12-01 12:57:26'),(2,2,'h123','LED Bulb',6.00,5,'2026-12-01 12:57:26'),(3,2,'h123','Refrigerator',24.00,1,'2026-12-01 12:57:26'),(4,2,'h123','Television',4.00,1,'2026-12-01 12:57:26'),(5,2,'h123','Air Conditioner',5.00,1,'2026-12-01 12:57:26'),(6,2,'h123','Fan',8.00,3,'2026-12-01 13:06:00'),(7,2,'h123','LED Bulb',6.00,5,'2026-12-01 13:06:00'),(8,2,'h123','Refrigerator',24.00,1,'2026-12-01 13:06:00'),(9,2,'h123','Television',4.00,1,'2026-12-01 13:06:00'),(10,2,'h123','Air Conditioner',5.00,1,'2026-12-01 13:06:00');
/*!40000 ALTER TABLE `readings` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `user_houses`
--

DROP TABLE IF EXISTS `user_houses`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_houses` (
  `userid` int NOT NULL,
  `houseid` varchar(50) NOT NULL,
  PRIMARY KEY (`userid`,`houseid`),
  KEY `houseid` (`houseid`),
  CONSTRAINT `fk_user_houses_user` FOREIGN KEY (`userid`) REFERENCES `users` (`user_id`) ON DELETE CASCADE,
  CONSTRAINT `user_houses_ibfk_2` FOREIGN KEY (`houseid`) REFERENCES `houses` (`houseid`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `user_houses`
--

LOCK TABLES `user_houses` WRITE;
/*!40000 ALTER TABLE `user_houses` DISABLE KEYS */;
INSERT INTO `user_houses` VALUES (2,'h123');
/*!40000 ALTER TABLE `user_houses` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `user_id` int NOT NULL AUTO_INCREMENT,
  `uname` varchar(100) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `houseid` varchar(50) DEFAULT NULL,
  PRIMARY KEY (`user_id`),
  KEY `fk_users_house` (`houseid`),
  CONSTRAINT `fk_users_house` FOREIGN KEY (`houseid`) REFERENCES `houses` (`houseid`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `users`
--

LOCK TABLES `users` WRITE;
/*!40000 ALTER TABLE `users` DISABLE KEYS */;
INSERT INTO `users` VALUES (2,'Manogna','$argon2id$v=19$m=65536,t=3,p=4$CJhKqYFIT52WVSNEvnHbgg$PZT+qLWZT9Ndm2g2/NdqzlrM2x2Zl+9sjwdvuAk5zgE','2026-12-01 12:57:26','h123');
/*!40000 ALTER TABLE `users` ENABLE KEYS */;
UNLOCK TABLES;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-12-06  1:01:04

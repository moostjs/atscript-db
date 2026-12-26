import mongodb from "../icons/mongodb.svg";
import mssql from "../icons/mssql.svg";
import mysql from "../icons/mysql.svg";
import postgres from "../icons/postgres.svg";
import sqlite from "../icons/sqlite.svg";

export interface Database {
  id: string;
  name: string;
  /** One colour, used as a mask. */
  logo: string;
  /** Dark enough for white text. */
  color: string;
}

export const DATABASES: Database[] = [
  { id: "pg", name: "PostgreSQL", logo: postgres, color: "#336791" },
  { id: "mysql", name: "MySQL, MariaDB", logo: mysql, color: "#00718a" },
  { id: "mssql", name: "SQL Server", logo: mssql, color: "#a4262c" },
  { id: "sqlite", name: "SQLite", logo: sqlite, color: "#0c6fb3" },
  { id: "mongo", name: "MongoDB", logo: mongodb, color: "#0b7a3a" },
];

---
name: csv-cleanup
title: CSV Cleanup
description: Cleans and normalizes messy CSV files. Use when the user asks to clean spreadsheet exports, normalize headers, remove duplicate rows, fix delimiters, or prepare CSV data for import into another system.
version: 1.0.0
tags: [csv, cleanup, data]
preferred_agents: [worker]
recommended_tools: [Read, Write, Bash]
required_tools: [Read]
file_patterns: [*.csv]
---

# CSV Cleanup

## Use When
- 用户要清洗 CSV 导出数据
- 需要统一列名、删除空行、处理重复记录

## Avoid When
- 用户要分析数据结论，而不是清洗文件
- 输入根本不是表格数据

## Quick Start
1. 先确认输入文件和目标输出格式
2. 检查表头、分隔符和异常值
3. 生成清洗后的文件并说明做了哪些转换

## Workflow
- 保留原始文件，优先输出一个新文件
- 先说明发现的问题，再执行清洗
- 如果转换规则可重复，优先写入脚本

## Validation
- 输出文件可被标准 CSV 读取
- 列名和行数变化要可解释

## Resources
- Template: [templates/cleanup-report.md](templates/cleanup-report.md)

#!pythonw
"""Stands in for an external editor: changes the file, and once more a few seconds later."""
import sys, time

def save(line):
    with open(sys.argv[1], 'a', newline='') as file:
        file.write(line + '\n')

save('first change')
time.sleep(5)
save('second change')
